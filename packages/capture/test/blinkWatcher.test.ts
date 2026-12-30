import { afterEach, describe, expect, it, vi } from 'vitest';
import { BLINK_GUARD_MARGIN_MS, BLINK_TEXT, blinkSummarySchema, type BlinkClassificationResult, type BlinkContextGetResponse, type BlinkContextPostRequest, type BlinkContextPostResponse, type BlinkEditRecord, type BlinkElementState, type BlinkSummary } from '@luci-dev/format/capture';
import {
  BLINK_ELEMENT_CAP,
  BLINK_LAST_RESULT_KEY_SUFFIX,
  BLINK_LAST_RESULT_MAX_CHARS,
  BLINK_MAX_CHUNK_MS,
  BLINK_ROLLING_BASELINE_KEY,
  BLINK_STORAGE_MAX_BYTES,
  BLINK_TAB_STALE_MS,
  buildBlinkSummaryPayload,
  buildPeekStylesMap,
  buildPeekStylesMapChunked,
  blinkLoadedModulePath,
  collectLoadedStylesheets,
  computeOldestTabBaselineAt,
  detectPageReactViteMarkers,
  evaluateSettleFilter,
  isEligibleBlinkElement,
  isUnsupportedHotReloadResourceUrl,
  normalizeBlinkSheetFile,
  packRollingBaseline,
  packRollingBaselineChunked,
  selectCappedElements,
  startBlinkWatcher,
  stripUrlQueryAndHash,
  unpackRollingBaseline,
  type BlinkStoredBaseline
} from '../src/ui/blinkWatcher.js';

function makeElementState(overrides: Partial<BlinkElementState> = {}): BlinkElementState {
  return {
    structuralKey: overrides.structuralKey ?? 'root>div[0]>button[0]',
    parentKey: overrides.parentKey ?? 'root>div[0]',
    name: overrides.name ?? 'Primary Button',
    component: overrides.component ?? 'PrimaryButton',
    selector: overrides.selector ?? 'button.primary',
    sourceFile: overrides.sourceFile ?? 'src/PrimaryButton.tsx',
    sourceLine: overrides.sourceLine ?? 12,
    ownerFiles: overrides.ownerFiles ?? ['src/PrimaryButton.tsx', 'src/App.tsx'],
    componentStylesheets: overrides.componentStylesheets ?? ['src/PrimaryButton.css'],
    rect: overrides.rect ?? { left: 10, top: 20, width: 120, height: 40 },
    containerId: overrides.containerId ?? 'card-1',
    inFlexOrGrid: overrides.inFlexOrGrid ?? false,
    domOrder: overrides.domOrder ?? 0,
    declared: overrides.declared ?? {
      width: { value: '120px', rule: { sheetFile: 'src/PrimaryButton.css', ruleText: '.btn { width: 120px; }' } },
      'padding-top': { value: '8px', rule: { sheetFile: 'src/PrimaryButton.css', ruleText: '.btn { padding-top: 8px; }' } }
    },
    styles: overrides.styles ?? {
      color: 'rgb(255, 255, 255)',
      'background-color': 'rgb(37, 99, 235)',
      'padding-top': '8px'
    },
    classes: overrides.classes ?? ['btn', 'primary'],
    attributes: overrides.attributes ?? { type: 'button' },
    inlineStyle: overrides.inlineStyle ?? '',
    hasRuntimeStyleMutation: overrides.hasRuntimeStyleMutation ?? false,
    ownText: overrides.ownText ?? 'Save',
    textFingerprint: overrides.textFingerprint ?? 'Save',
    matchedRules: overrides.matchedRules ?? [{ sheetFile: 'src/PrimaryButton.css', ruleText: '.btn { color: white; }' }],
    animatedQuiet: overrides.animatedQuiet ?? false,
    ...(overrides.interactionProps ? { interactionProps: overrides.interactionProps } : {}),
    ...(overrides.untracedDeclared ? { untracedDeclared: overrides.untracedDeclared } : {})
  };
}

class FakeStyleDeclaration {
  private map = new Map<string, string>();
  public cssText = '';
  public fontSize = '16px';
  public display = 'block';
  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.map.set(k, v);
    if (initial.display) this.display = initial.display;
    if (initial['font-size']) this.fontSize = initial['font-size'];
  }
  setProperty(prop: string, val: string) {
    this.map.set(prop, val);
    if (prop === 'display') this.display = val;
  }
  getPropertyValue(prop: string): string {
    return this.map.get(prop) ?? '';
  }
  get length(): number {
    return this.map.size;
  }
  item(i: number): string {
    return [...this.map.keys()][i] ?? '';
  }
  getPropertyPriority(): string {
    return '';
  }
}

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return [...store.keys()][i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(k, String(v)); }
  };
}

describe('blinkWatcher pure helpers', () => {
  it('exposes the expected constants', () => {
    expect(BLINK_ELEMENT_CAP).toBe(5000);
    expect(BLINK_STORAGE_MAX_BYTES).toBe(512 * 1024);
    expect(BLINK_MAX_CHUNK_MS).toBe(40);
  });

  describe('evaluateSettleFilter (settle and quiet filters)', () => {
    const base = {
      inEditTurn: false,
      lastUserInputAt: 0,
      now: 10_000,
      styleMutatedDuringSettle: false,
      hasActiveCssAnimation: false,
      viewportBefore: { width: 1280, height: 800 },
      viewportAfter: { width: 1280, height: 800 }
    };

    it('resets baseline quietly when viewport width or height changes by >= 2px', () => {
      expect(evaluateSettleFilter({ ...base, viewportAfter: { width: 1282, height: 800 } })).toEqual({
        action: 'reset-quiet',
        reason: 'viewport-resized'
      });
      expect(evaluateSettleFilter({ ...base, viewportAfter: { width: 1280, height: 798 } })).toEqual({
        action: 'reset-quiet',
        reason: 'viewport-resized'
      });
      expect(evaluateSettleFilter({ ...base, viewportAfter: { width: 1281, height: 801 } })).toEqual({
        action: 'proceed'
      });
    });

    it('stays quiet when script mutates style attribute during settle window outside an agent turn', () => {
      expect(evaluateSettleFilter({ ...base, styleMutatedDuringSettle: true })).toEqual({
        action: 'stay-quiet',
        reason: 'style-attribute-animated'
      });
      expect(evaluateSettleFilter({ ...base, styleMutatedDuringSettle: true, inEditTurn: true })).toEqual({
        action: 'proceed'
      });
    });

    it('stays quiet when active non-Luci CSS animations or recent user input exist outside an agent turn', () => {
      expect(evaluateSettleFilter({ ...base, hasActiveCssAnimation: true })).toEqual({
        action: 'stay-quiet',
        reason: 'css-animation-active'
      });
      expect(evaluateSettleFilter({ ...base, lastUserInputAt: 9600, now: 10_000 })).toEqual({
        action: 'stay-quiet',
        reason: 'user-input-guard'
      });
      expect(evaluateSettleFilter({ ...base, lastUserInputAt: 9300, now: 10_000 })).toEqual({
        action: 'proceed'
      });
      expect(evaluateSettleFilter({ ...base, lastUserInputAt: 9900, now: 10_000, inEditTurn: true })).toEqual({
        action: 'proceed'
      });
    });
  });

  describe('isEligibleBlinkElement and selectCappedElements', () => {
    function fakeEl(opts: {
      tag?: string;
      attrs?: Record<string, string>;
      rect?: { width: number; height: number };
      display?: string;
      namespaceURI?: string;
      inBody?: boolean;
      inSvg?: boolean;
      inAriaHidden?: boolean;
      inLuci?: boolean;
    }): { el: Element; doc: Document; cs: CSSStyleDeclaration; rect: { width: number; height: number } } {
      const attrs = opts.attrs ?? {};
      const body = {
        contains: () => opts.inBody ?? true
      } as unknown as HTMLElement;
      const doc = { body, defaultView: null } as unknown as Document;
      const el = {
        tagName: (opts.tag ?? 'DIV').toUpperCase(),
        namespaceURI: opts.namespaceURI ?? 'http://www.w3.org/1999/xhtml',
        getAttribute: (k: string) => (k in attrs ? attrs[k]! : null),
        hasAttribute: (k: string) => k in attrs,
        closest: (sel: string) => {
          if (sel === '[data-luci-ui]' || sel === '[data-luci-feedback]') return opts.inLuci ? {} : null;
          if (sel === '[aria-hidden="true"]') {
            return opts.inAriaHidden
              ? {
                  hasAttribute: (k: string) => k in attrs,
                  getAttribute: (k: string) => (k in attrs ? attrs[k]! : null),
                  className: attrs.class ?? ''
                }
              : null;
          }
          if (sel === 'svg') return opts.inSvg ? {} : null;
          return null;
        }
      } as unknown as Element;
      const cs = new FakeStyleDeclaration({ display: opts.display ?? 'block' }) as unknown as CSSStyleDeclaration;
      const rect = opts.rect ?? { width: 100, height: 32 };
      return { el, doc, cs, rect };
    }

    it('filters invisible, inline-formatting, svg-internal, aria-hidden skeletons and Luci elements unless forceInclude', () => {
      const normal = fakeEl({ tag: 'div' });
      expect(isEligibleBlinkElement(normal.el, normal.doc, normal)).toBe(true);

      const script = fakeEl({ tag: 'script' });
      expect(isEligibleBlinkElement(script.el, script.doc, script)).toBe(false);

      const zero = fakeEl({ tag: 'div', rect: { width: 0, height: 20 } });
      expect(isEligibleBlinkElement(zero.el, zero.doc, zero)).toBe(false);

      const hidden = fakeEl({ tag: 'div', display: 'none' });
      expect(isEligibleBlinkElement(hidden.el, hidden.doc, hidden)).toBe(false);

      const luci = fakeEl({ tag: 'div', inLuci: true });
      expect(isEligibleBlinkElement(luci.el, luci.doc, luci)).toBe(false);

      const strong = fakeEl({ tag: 'strong' });
      expect(isEligibleBlinkElement(strong.el, strong.doc, strong)).toBe(false);
      expect(isEligibleBlinkElement(strong.el, strong.doc, { ...strong, forceInclude: true })).toBe(true);

      const span = fakeEl({ tag: 'span' });
      expect(isEligibleBlinkElement(span.el, span.doc, span)).toBe(true);

      const ariaHiddenPlain = fakeEl({ tag: 'div', inAriaHidden: true });
      expect(isEligibleBlinkElement(ariaHiddenPlain.el, ariaHiddenPlain.doc, ariaHiddenPlain)).toBe(true);

      const ariaHiddenSkeleton = fakeEl({ tag: 'div', inAriaHidden: true, attrs: { class: 'card-skeleton' } });
      expect(isEligibleBlinkElement(ariaHiddenSkeleton.el, ariaHiddenSkeleton.doc, ariaHiddenSkeleton)).toBe(false);
      expect(isEligibleBlinkElement(ariaHiddenSkeleton.el, ariaHiddenSkeleton.doc, { ...ariaHiddenSkeleton, forceInclude: true })).toBe(true);

      const svgOuter = fakeEl({ tag: 'svg', namespaceURI: 'http://www.w3.org/2000/svg' });
      expect(isEligibleBlinkElement(svgOuter.el, svgOuter.doc, svgOuter)).toBe(true);

      const svgPath = fakeEl({ tag: 'path', namespaceURI: 'http://www.w3.org/2000/svg', inSvg: true });
      expect(isEligibleBlinkElement(svgPath.el, svgPath.doc, svgPath)).toBe(false);
    });

    it('caps at elementCap preferring in-viewport elements and sets the exact coverage reason', () => {
      const vp = { width: 1280, height: 800 };
      const belowFoldItems = Array.from({ length: 6 }, (_, i) => ({
        id: i,
        domOrder: i,
        rect: i < 2
          ? { left: 10, top: 100 + i * 50, right: 200, bottom: 140 + i * 50 }
          : { left: 10, top: 1000 + i * 50, right: 200, bottom: 1040 + i * 50 }
      }));

      const underCap = selectCappedElements(belowFoldItems, vp, 10);
      expect(underCap.coverage).toBeUndefined();
      expect(underCap.selected.length).toBe(6);

      const cappedBelow = selectCappedElements(belowFoldItems, vp, 3);
      expect(cappedBelow.totalEligible).toBe(6);
      expect(cappedBelow.selected.map(x => x.id)).toEqual([0, 1, 2]);
      expect(cappedBelow.coverage).toEqual({
        checked: 3,
        total: 6,
        reason: 'the rest are below the fold'
      });

      const wideItems = [
        { id: 0, domOrder: 0, rect: { left: 1500, top: 100, right: 1700, bottom: 140 } }, // sideways off-viewport
        { id: 1, domOrder: 1, rect: { left: 10, top: 100, right: 200, bottom: 140 } }, // in viewport
        { id: 2, domOrder: 2, rect: { left: 10, top: 200, right: 200, bottom: 240 } }, // in viewport
        { id: 3, domOrder: 3, rect: { left: 10, top: 1200, right: 200, bottom: 1240 } } // below fold
      ];
      const cappedLarge = selectCappedElements(wideItems, vp, 2);
      expect(cappedLarge.selected.map(x => x.domOrder)).toEqual([1, 2]);
      expect(cappedLarge.coverage).toEqual({
        checked: 2,
        total: 4,
        reason: 'the page is too large'
      });
    });
  });

  describe('Vite / React markers & URL collection', () => {
    it('detects Vite and React markers on a page', () => {
      const origNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;
      (globalThis as { NodeFilter?: unknown }).NodeFilter = { SHOW_ELEMENT: 1 };
      try {
        const makeDoc = (opts: { vite?: boolean; react?: boolean }) => {
          const body: Record<string, unknown> = opts.react ? { __reactFiber$root: {} } : {};
          return {
            defaultView: {},
            body,
            createTreeWalker: () => ({ nextNode: () => null }),
            querySelector: (sel: string) => {
              if (opts.vite && sel.includes('vite')) return {};
              return null;
            },
            querySelectorAll: () => []
          } as unknown as Document;
        };

        expect(detectPageReactViteMarkers(makeDoc({ vite: true, react: true }))).toEqual({
          hasVite: true,
          hasReact: true,
          supported: true
        });
        expect(detectPageReactViteMarkers(makeDoc({ vite: true, react: false }))).toEqual({
          hasVite: true,
          hasReact: false,
          supported: false
        });
        expect(detectPageReactViteMarkers(makeDoc({ vite: false, react: true }))).toEqual({
          hasVite: false,
          hasReact: true,
          supported: false
        });
      } finally {
        (globalThis as { NodeFilter?: unknown }).NodeFilter = origNodeFilter;
      }
    });

    it('collects loaded stylesheets and project module paths, and knows hot-reload requests of other stacks', () => {
      const makeFakeNode = (attrs: Record<string, string>) => ({
        tagName: 'STYLE',
        getAttribute: (k: string) => attrs[k] ?? null,
        hasAttribute: (k: string) => k in attrs,
        closest: () => null
      });
      const fakeDoc = {
        querySelectorAll: (sel: string) => {
          if (sel === 'style[data-vite-dev-id]') {
            return [
              makeFakeNode({ 'data-vite-dev-id': 'E:/app/src/Card.css' }),
              makeFakeNode({ 'data-vite-dev-id': '/src/theme.css' })
            ];
          }
          if (sel === 'link[rel~="stylesheet"][href]') {
            return [makeFakeNode({ href: '/src/global.css?t=12' })];
          }
          return [];
        }
      } as unknown as Document;

      expect(collectLoadedStylesheets(fakeDoc)).toEqual(['E:/app/src/Card.css', '/src/theme.css', '/src/global.css?t=12']);

      const origin = 'http://localhost:5173';
      expect(blinkLoadedModulePath(`${origin}/src/useThing.ts?t=300`, origin)).toBe('/src/useThing.ts');
      expect(blinkLoadedModulePath(`${origin}/src/Card.css?import`, origin)).toBe('/src/Card.css');
      expect(blinkLoadedModulePath(`${origin}/@vite/client`, origin)).toBeNull();
      expect(blinkLoadedModulePath(`${origin}/node_modules/.vite/deps/react.js?v=1`, origin)).toBeNull();
      expect(blinkLoadedModulePath(`${origin}/api/items`, origin)).toBeNull();
      expect(blinkLoadedModulePath(`${origin}/logo.png`, origin)).toBeNull();
      expect(blinkLoadedModulePath('https://cdn.example.com/lib.js', origin)).toBeNull();
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/_next/static/webpack/123.hot-update.json', 'http://localhost:3000')).toBe(true);
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/_next/static/chunks/main.js', 'http://localhost:3000')).toBe(false);
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/__webpack_hmr', 'http://localhost:3000')).toBe(true);
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/__parcel_hmr', 'http://localhost:3000')).toBe(true);
      // A query on an ordinary file (cache busting, a lazy route) is not a hot reload
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/main.js?t=1764900000000', 'http://localhost:3000')).toBe(false);
      expect(isUnsupportedHotReloadResourceUrl('http://localhost:3000/app.css?v=3', 'http://localhost:3000')).toBe(false);
    });

    it('normalizes stylesheet IDs and /@fs/ URLs into project-relative paths', () => {
      expect(normalizeBlinkSheetFile('http://localhost:5173/src/Button.css?t=123', { origin: 'http://localhost:5173' })).toBe('src/Button.css');
      expect(normalizeBlinkSheetFile('/@fs/E:/Luci/test-app/src/App.css', { projectDir: 'E:\\Luci\\test-app' })).toBe('src/App.css');
    });
  });

  describe('sessionStorage packing, 512 KB limit, and reload fallback', () => {
    it('packs rule lists once per sheet and round-trips baseline cleanly', () => {
      const el1 = makeElementState({
        structuralKey: 'k1',
        domOrder: 0,
        interactionProps: ['background-color', 'color', 'rect']
      });
      const el2 = makeElementState({ structuralKey: 'k2', name: 'Secondary', domOrder: 1 });
      const baseline: BlinkStoredBaseline = {
        version: 1,
        route: '/dashboard',
        serverBaselineAt: 1_700_000_000_000,
        allReadable: true,
        viewport: { width: 1280, height: 800 },
        coverage: { checked: 2, total: 10, reason: 'the rest are below the fold' },
        sheetRules: { 'src/PrimaryButton.css': ['.btn { width: 120px; }', '.btn { padding-top: 8px; }'] },
        elements: [el1, el2],
        peekExtra: { k1: { width: '120px', 'border-radius': '6px' } }
      };

      const packed = packRollingBaseline(baseline);
      expect(packed.withinLimit).toBe(true);
      expect(packed.bytes).toBeLessThan(BLINK_STORAGE_MAX_BYTES);
      const rawPacked = JSON.parse(packed.json) as { elements: unknown[][] };
      expect(rawPacked.elements[0]).toHaveLength(25);
      expect(rawPacked.elements[1]).toHaveLength(24);

      const unpacked = unpackRollingBaseline(packed.json, '/dashboard');
      expect(unpacked).not.toBeNull();
      expect(unpacked && 'lost' in unpacked).toBe(false);
      if (unpacked && !('lost' in unpacked)) {
        expect(unpacked.route).toBe('/dashboard');
        expect(unpacked.serverBaselineAt).toBe(1_700_000_000_000);
        expect(unpacked.coverage).toEqual(baseline.coverage);
        expect(unpacked.sheetRules).toEqual(baseline.sheetRules);
        expect(unpacked.elements).toHaveLength(2);
        expect(unpacked.elements[0]!.declared.width?.rule?.ruleText).toBe('.btn { width: 120px; }');
        expect(unpacked.elements[0]!.interactionProps).toEqual(['background-color', 'color', 'rect']);
        expect(unpacked.elements[1]!.interactionProps).toBeUndefined();
        expect(unpacked.peekExtra?.k1).toEqual({ width: '120px', 'border-radius': '6px' });
      }

      // Different route returns null
      expect(unpackRollingBaseline(packed.json, '/other')).toBeNull();
    });

    it('detects > 512 KB limit and unpacks the lost-on-reload marker', () => {
      const many: BlinkElementState[] = Array.from({ length: 400 }, (_, i) =>
        makeElementState({
          structuralKey: `root>div[${i}]`,
          name: `Item ${i}`,
          ownText: `Unique label text ${i} ${'x'.repeat(200)}`,
          textFingerprint: `Unique label text ${i}`
        })
      );
      const bigBaseline: BlinkStoredBaseline = {
        version: 1,
        route: '/',
        serverBaselineAt: 100,
        allReadable: true,
        viewport: { width: 1280, height: 800 },
        sheetRules: {},
        elements: many
      };

      // Verify custom cap and default 512 KB enforcement
      const smallLimit = packRollingBaseline(bigBaseline, 2048);
      expect(smallLimit.withinLimit).toBe(false);
      expect(smallLimit.bytes).toBeGreaterThan(2048);

      const lostJson = JSON.stringify({ v: 2, lost: true, route: '/', serverBaselineAt: 100 });
      expect(unpackRollingBaseline(lostJson, '/')).toEqual({
        lost: true,
        route: '/',
        serverBaselineAt: 100
      });

      // Old v1 stored payloads are dropped safely
      expect(unpackRollingBaseline(JSON.stringify({ v: 1, lost: true, route: '/', serverBaselineAt: 100 }), '/')).toBeNull();
      expect(unpackRollingBaseline(JSON.stringify({ v: 1, route: '/', serverBaselineAt: 100, elements: [] }), '/')).toBeNull();
    });

    it('pools identical declared maps once and packs/unpacks parent-relative selectors including shadow roots', () => {
      const parent = makeElementState({
        structuralKey: 'k-main',
        parentKey: 'body',
        selector: '#root > main:nth-of-type(1)',
        domOrder: 0
      });
      const child1 = makeElementState({
        structuralKey: 'k-card-1',
        parentKey: 'k-main',
        selector: '#root > main:nth-of-type(1) > article:nth-of-type(1)',
        domOrder: 1
      });
      const child2 = makeElementState({
        structuralKey: 'k-card-2',
        parentKey: 'k-main',
        selector: '#root > main:nth-of-type(1) > article:nth-of-type(2)',
        domOrder: 2
      });
      const shadowChild = makeElementState({
        structuralKey: 'k-shadow-1',
        parentKey: 'k-card-2',
        selector: '#root > main:nth-of-type(1) > article:nth-of-type(2) >> div:nth-of-type(1)',
        domOrder: 3
      });
      const packed = packRollingBaseline({
        version: 1,
        route: '/',
        serverBaselineAt: 100,
        allReadable: true,
        viewport: { width: 1280, height: 800 },
        sheetRules: {},
        elements: [parent, child1, child2, shadowChild]
      });
      const raw = JSON.parse(packed.json);
      expect(raw.v).toBe(2);
      // All four share identical declared map -> pooled once
      expect(raw.declPool).toHaveLength(1);
      expect(raw.elements[1][4]).toBe('>article:nth-of-type(1)');
      expect(raw.elements[3][4]).toBe('>>div:nth-of-type(1)');

      const unpacked = unpackRollingBaseline(packed.json, '/');
      expect(unpacked && !('lost' in unpacked)).toBe(true);
      if (unpacked && !('lost' in unpacked)) {
        expect(unpacked.elements.map(e => e.selector)).toEqual([
          '#root > main:nth-of-type(1)',
          '#root > main:nth-of-type(1) > article:nth-of-type(1)',
          '#root > main:nth-of-type(1) > article:nth-of-type(2)',
          '#root > main:nth-of-type(1) > article:nth-of-type(2) >> div:nth-of-type(1)'
        ]);
        expect(unpacked.elements[2]!.declared).toEqual(child2.declared);
      }
    });
  });

  describe('computeOldestTabBaselineAt', () => {
    it('keeps live hidden tabs well past 35s (5-minute limit), picks the older baseline, and never returns newer than selfBaselineAt', () => {
      const now = 500_000;
      expect(BLINK_TAB_STALE_MS).toBeGreaterThanOrEqual(5 * 60_000);
      const map = {
        'tab-a': { baselineAt: 90_000, lastSeenAt: now - 5_000 },
        'tab-hidden-90s': { baselineAt: 70_000, lastSeenAt: now - 90_000 },
        'tab-stale': { baselineAt: 10_000, lastSeenAt: now - (BLINK_TAB_STALE_MS + 100) }
      };
      expect(computeOldestTabBaselineAt(map, 95_000, now)).toBe(70_000);
      expect(computeOldestTabBaselineAt(map, 50_000, now)).toBe(50_000);
    });
  });

  describe('stripUrlQueryAndHash', () => {
    it('strips query string and hash from pageUrl while keeping origin and pathname', () => {
      expect(stripUrlQueryAndHash('http://localhost:5173/pricing?plan=pro#details')).toBe('http://localhost:5173/pricing');
      expect(stripUrlQueryAndHash('http://localhost:5173/?a=1#top')).toBe('http://localhost:5173/');
    });
  });

  describe('buildBlinkSummaryPayload & buildPeekStylesMap', () => {
    it('builds summary payload and before/after peek styles correctly', () => {
      const beforeEl = makeElementState({
        structuralKey: 'k-card',
        styles: { 'padding-top': '16px', color: 'rgb(0, 0, 0)' }
      });
      const afterEl = makeElementState({
        structuralKey: 'k-card',
        styles: { 'padding-top': '24px', color: 'rgb(0, 0, 0)' }
      });
      const result = {
        status: 'side-effects' as const,
        summaryLine: '1 side effect outside the files you edited.',
        changesNotChecked: false,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: [{
          name: 'Side Card',
          selector: '.side-card',
          structuralKey: 'k-card',
          kind: 'rule' as const,
          reason: 'Unexpected style change',
          sourceFile: 'src/SideCard.tsx',
          descendantCount: 2,
          descendants: []
        }],
        askedFor: [],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: []
      };

      const summary = buildBlinkSummaryPayload(result, 'http://localhost:5173/', '2026-12-05T00:00:00.000Z');
      expect(summary.counts).toEqual({ askedFor: 0, movedAlong: 0, sideEffects: 1, notChecked: 0 });
      expect(summary.findings[0]).toMatchObject({
        bucket: 'side-effect',
        name: 'Side Card',
        insideCount: 2,
        sourceFile: 'src/SideCard.tsx'
      });

      const peek = buildPeekStylesMap(result, [beforeEl], [afterEl]);
      expect(peek['k-card']).toEqual({
        'padding-top': { before: '16px', after: '24px' }
      });
    });

    it('preserves summaryLine: null for untraced edits alongside lists and emits per-row A1 vs non-A1 reasons', () => {
      const summary = buildBlinkSummaryPayload({
        status: 'not-checked',
        summaryLine: null,
        changesNotChecked: true,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: [],
        askedFor: [],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: [
          {
            name: 'Card 2',
            selector: '#card-2',
            structuralKey: 'k-c2',
            untracedFile: 'src/Card.css',
            reason: "Luci can't check this style change from src/Card.css yet."
          },
          {
            name: 'Badge 1',
            selector: '#badge-1',
            structuralKey: 'k-b1',
            untracedFile: 'src/Badge.css',
            reason: "Luci can't check this style change from src/Badge.css yet."
          },
          {
            name: 'Unknown',
            selector: '#unknown',
            structuralKey: 'k-unk'
          }
        ],
        unattributedMessage: BLINK_TEXT.unattributedNotChecked(1)
      }, 'http://localhost:5173/');
      expect(summary.summaryLine).toBeNull();
      expect(summary.findings).toEqual([
        {
          bucket: 'not-checked',
          name: 'Card 2',
          selector: '#card-2',
          sourceFile: null,
          editedFile: 'src/Card.css',
          reason: "Luci can't check this style change from src/Card.css yet.",
          insideCount: 0
        },
        {
          bucket: 'not-checked',
          name: 'Badge 1',
          selector: '#badge-1',
          sourceFile: null,
          editedFile: 'src/Badge.css',
          reason: "Luci can't check this style change from src/Badge.css yet.",
          insideCount: 0
        },
        {
          bucket: 'not-checked',
          name: 'Unknown',
          selector: '#unknown',
          sourceFile: null,
          reason: "1 change not checked. Luci couldn't tell which file it came from.",
          insideCount: 0
        }
      ]);
    });
  });
});

describe('startBlinkWatcher request/response flow with mocked bridge', () => {
  const originalGlobals = {
    Element: (globalThis as { Element?: unknown }).Element,
    NodeFilter: (globalThis as { NodeFilter?: unknown }).NodeFilter,
    DOMRect: (globalThis as { DOMRect?: unknown }).DOMRect
  };

  afterEach(() => {
    (globalThis as { Element?: unknown }).Element = originalGlobals.Element;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = originalGlobals.NodeFilter;
    (globalThis as { DOMRect?: unknown }).DOMRect = originalGlobals.DOMRect;
  });

  function installDomHarness(options: { viteSupported?: boolean } = {}) {
    class MockRect {
      left: number; top: number; width: number; height: number; right: number; bottom: number;
      constructor(x = 0, y = 0, w = 0, h = 0) {
        this.left = x; this.top = y; this.width = w; this.height = h;
        this.right = x + w; this.bottom = y + h;
      }
    }
    const matchCompound = (el: MockElement, compound: string): boolean => {
      let rest = compound.trim();
      if (!rest) return false;
      const nthMatch = /:nth-of-type\((\d+)\)/.exec(rest);
      if (nthMatch) {
        const expected = Number(nthMatch[1]);
        const sibs = el.parentElement
          ? el.parentElement.children.filter(c => c.tagName === el.tagName)
          : [el];
        if (sibs.indexOf(el) + 1 !== expected) return false;
        rest = rest.replace(nthMatch[0], '');
      }
      const attrMatches = [...rest.matchAll(/\[([^\]=*~]+)(?:([*~]?=)["']?([^"'\]]*)["']?)?\]/g)];
      for (const m of attrMatches) {
        const attrName = m[1]!;
        const op = m[2];
        const expectedVal = m[3] ?? '';
        const has = attrName === 'id' ? Boolean(el.id || el.attributes.id) : attrName in el.attributes;
        if (!has) return false;
        const actualVal = attrName === 'id' ? (el.id || el.attributes.id || '') : (el.attributes[attrName] ?? '');
        if (op === '=' && actualVal !== expectedVal) return false;
        if (op === '*=' && !actualVal.includes(expectedVal)) return false;
        if (op === '~=' && !actualVal.split(/\s+/).includes(expectedVal)) return false;
        rest = rest.replace(m[0], '');
      }
      const idMatch = /#([\w-]+)/.exec(rest);
      if (idMatch) {
        if (el.id !== idMatch[1] && el.attributes.id !== idMatch[1]) return false;
        rest = rest.replace(idMatch[0], '');
      }
      for (const clsMatch of rest.matchAll(/\.([\w-]+)/g)) {
        const clsList = (el.className || el.attributes.class || '').split(/\s+/);
        if (!clsList.includes(clsMatch[1]!)) return false;
      }
      rest = rest.replace(/\.[\w-]+/g, '');
      if (rest && rest !== '*') {
        if (el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
      }
      return true;
    };

    const matchSingleSelector = (el: MockElement, sel: string): boolean => {
      const tokens = sel.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
      let cur: MockElement | null = el;
      let idx = tokens.length - 1;
      if (!matchCompound(cur, tokens[idx]!)) return false;
      idx -= 1;
      while (idx >= 0) {
        if (tokens[idx] === '>') {
          idx -= 1;
          cur = cur.parentElement;
          if (!cur || !matchCompound(cur, tokens[idx]!)) return false;
          idx -= 1;
        } else {
          let anc: MockElement | null = cur.parentElement;
          while (anc && !matchCompound(anc, tokens[idx]!)) anc = anc.parentElement;
          if (!anc) return false;
          cur = anc;
          idx -= 1;
        }
      }
      return true;
    };

    const matchSelectorList = (el: MockElement, sel: string): boolean =>
      sel.split(',').some(part => matchSingleSelector(el, part));

    class MockElement {
      tagName: string;
      nodeType = 1;
      namespaceURI = 'http://www.w3.org/1999/xhtml';
      parentElement: MockElement | null = null;
      children: MockElement[] = [];
      childNodes: MockElement[] = [];
      classList = { [Symbol.iterator]: function* () { yield* []; } } as unknown as DOMTokenList;
      style = new FakeStyleDeclaration() as unknown as CSSStyleDeclaration;
      attributes: Record<string, string> = {};
      ownerDocument: unknown = null;
      id = '';
      className = '';
      textContent = '';
      private _rect = new MockRect(0, 0, 120, 40);
      private _computed: FakeStyleDeclaration;

      constructor(tag: string, attrs: Record<string, string> = {}, computed: Record<string, string> = {}, text = '') {
        this.tagName = tag.toUpperCase();
        this.attributes = { ...attrs };
        this.id = attrs.id ?? '';
        this.textContent = text;
        this._computed = new FakeStyleDeclaration({
          display: 'block',
          color: 'rgb(17, 17, 17)',
          'background-color': 'rgba(0, 0, 0, 0)',
          'padding-top': '16px',
          ...computed
        });
      }
      setComputed(prop: string, val: string) { this._computed.setProperty(prop, val); }
      getComputed() { return this._computed; }
      setRect(x: number, y: number, w: number, h: number) { this._rect = new MockRect(x, y, w, h); }
      getBoundingClientRect() { return this._rect; }
      getRootNode() { return this.ownerDocument; }
      matches(sel: string) { return matchSelectorList(this, sel); }
      querySelector(sel: string): MockElement | null {
        const visit = (n: MockElement): MockElement | null => {
          for (const c of n.children) {
            if (matchSelectorList(c, sel)) return c;
            const hit = visit(c);
            if (hit) return hit;
          }
          return null;
        };
        return visit(this);
      }
      querySelectorAll(sel: string): MockElement[] {
        const out: MockElement[] = [];
        const visit = (n: MockElement) => {
          for (const c of n.children) {
            if (matchSelectorList(c, sel)) out.push(c);
            visit(c);
          }
        };
        visit(this);
        return out;
      }
      getAttribute(k: string) { return k in this.attributes ? this.attributes[k]! : null; }
      hasAttribute(k: string) { return k in this.attributes; }
      contains(other: MockElement | null): boolean {
        let cur: MockElement | null = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      closest(sel: string): MockElement | null {
        let cur: MockElement | null = this;
        while (cur) {
          if (sel === '[data-luci-ui]' && 'data-luci-ui' in cur.attributes) return cur;
          if (sel === '[data-luci-feedback]' && 'data-luci-feedback' in cur.attributes) return cur;
          if (sel === '[aria-hidden="true"]' && cur.attributes['aria-hidden'] === 'true') return cur;
          if (sel === 'svg' && cur.tagName.toLowerCase() === 'svg') return cur;
          if (sel === 'style[data-vite-dev-id]' && cur.tagName.toLowerCase() === 'style' && cur.attributes['data-vite-dev-id']) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      appendChild(child: MockElement) {
        child.parentElement = this;
        this.children.push(child);
        this.childNodes.push(child);
        return child;
      }
    }

    (globalThis as { Element?: unknown }).Element = MockElement;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = { SHOW_ELEMENT: 1 };
    (globalThis as { DOMRect?: unknown }).DOMRect = MockRect;

    const body = new MockElement('body');
    body.setRect(0, 0, 1280, 800);
    const primaryEl = new MockElement('section', { id: 'primary-card', class: 'card', 'aria-label': 'Primary Card' }, { 'background-color': 'rgb(255, 255, 255)' }, 'Primary');
    primaryEl.className = 'card';
    primaryEl.classList = { [Symbol.iterator]: function* () { yield* primaryEl.className.split(/\s+/).filter(Boolean); } } as unknown as DOMTokenList;
    primaryEl.setRect(20, 40, 300, 120);
    body.appendChild(primaryEl);

    const cardEl = new MockElement('section', { id: 'side-card', class: 'card', 'aria-label': 'Side Card' }, { 'background-color': 'rgb(255, 255, 255)' }, 'Side');
    cardEl.className = 'card';
    cardEl.classList = { [Symbol.iterator]: function* () { yield* cardEl.className.split(/\s+/).filter(Boolean); } } as unknown as DOMTokenList;
    cardEl.setRect(20, 200, 300, 120);
    body.appendChild(cardEl);
    if (options.viteSupported !== false) {
      (cardEl as unknown as Record<string, unknown>).__reactFiber$card = {};
    }

    const head = new MockElement('head');
    if (options.viteSupported !== false) {
      const styleEl = new MockElement('style', { 'data-vite-dev-id': '/src/SideCard.css' });
      head.appendChild(styleEl);
    }

    const storage = makeMemoryStorage();
    const local = makeMemoryStorage();
    const win: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { origin: 'http://localhost:5173', href: 'http://localhost:5173/', pathname: '/', search: '' },
      sessionStorage: storage,
      localStorage: local,
      getComputedStyle: (el: MockElement) => el.getComputed(),
      addEventListener: () => {},
      removeEventListener: () => {},
      document: null,
      ...(options.viteSupported !== false
        ? {
            __vite_plugin_react_preamble_installed__: true,
            __REACT_DEVTOOLS_GLOBAL_HOOK__: {}
          }
        : {})
    };

    const htmlEl = new MockElement('html');
    htmlEl.appendChild(head);
    htmlEl.appendChild(body);
    const allDomElements = (): MockElement[] => {
      const out: MockElement[] = [htmlEl];
      const visit = (n: MockElement) => {
        for (const c of n.children) {
          out.push(c);
          visit(c);
        }
      };
      visit(htmlEl);
      return out;
    };

    const doc = {
      nodeType: 9,
      defaultView: win,
      body,
      head,
      documentElement: htmlEl,
      styleSheets: [],
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: (sel: string) => {
        for (const el of allDomElements()) {
          if (matchSelectorList(el, sel)) return el;
        }
        return null;
      },
      querySelectorAll: (sel: string) => allDomElements().filter(el => matchSelectorList(el, sel)),
      createTreeWalker: (root: MockElement) => {
        const list: MockElement[] = [];
        const walk = (n: MockElement) => {
          for (const c of n.children) {
            list.push(c);
            walk(c);
          }
        };
        walk(root);
        let idx = -1;
        return {
          nextNode: () => {
            idx += 1;
            return list[idx] ?? null;
          }
        };
      }
    } as unknown as Document;
    win.document = doc;
    body.ownerDocument = doc;
    primaryEl.ownerDocument = doc;
    cardEl.ownerDocument = doc;
    head.ownerDocument = doc;
    htmlEl.ownerDocument = doc;

    return { doc, win, body, primaryEl, cardEl, storage, MockElement };
  }

  it('keeps unsupported stack pill/classification null on load, writes nothing to blink.json, and marks Changes not checked only after hot reload', async () => {
    const { doc, win } = installDomHarness({ viteSupported: false });
    const summaries: BlinkSummary[] = [];
    const updates: unknown[] = [];
    let poCallback: ((list: { getEntries: () => { name: string; startTime: number }[] }) => void) | null = null;
    let observeOpts: unknown = null;
    class MockPerformanceObserver {
      constructor(cb: (list: { getEntries: () => { name: string; startTime: number }[] }) => void) {
        poCallback = cb;
      }
      observe(opts: unknown) {
        observeOpts = opts;
      }
      takeRecords() { return []; }
      disconnect() {}
    }
    (win as Record<string, unknown>).PerformanceObserver = MockPerformanceObserver;

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => ({
          supported: false,
          framework: 'next',
          buildSystem: 'webpack',
          editTracking: { active: false, agents: [] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => { throw new Error('should not post context'); },
        postBlinkSummary: async s => { summaries.push(s); return { ok: true }; }
      },
      onUpdate: u => { updates.push(u); }
    });

    const st = await watcher.run();
    expect(observeOpts).toEqual({ type: 'resource', buffered: true });
    expect(st.supported).toBe(false);
    expect(st.classification).toBeNull();
    expect(st.summary).toBeNull();
    expect(summaries).toHaveLength(0);

    // Normal non-update request stays quiet
    poCallback!({ getEntries: () => [{ name: 'http://localhost:5173/_next/static/chunks/page.js', startTime: performance.now() + 100 }] });
    expect(watcher.getState().classification).toBeNull();

    // Hot-reload request marks Changes not checked without snapshots or writing blink.json
    poCallback!({ getEntries: () => [{ name: 'http://localhost:5173/_next/static/webpack/abc.hot-update.json', startTime: performance.now() + 200 }] });
    const afterHot = watcher.getState();
    expect(afterHot.supported).toBe(false);
    expect(afterHot.classification?.changesNotChecked).toBe(true);
    expect(afterHot.classification?.summaryLine).toBe(BLINK_TEXT.unsupportedDevServer);
    expect(afterHot.summary).toBeNull();
    expect(summaries).toHaveLength(0);
    expect(updates.length).toBeGreaterThanOrEqual(2);

    watcher.stop();
  });

  it('sets disconnected: true when luci serve bridge fails', async () => {
    const { doc } = installDomHarness({ viteSupported: true });
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => { throw new Error('ECONNREFUSED'); },
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => { throw new Error('ECONNREFUSED'); },
        postBlinkSummary: async () => { throw new Error('ECONNREFUSED'); }
      },
      onUpdate: () => {}
    });

    const st = await watcher.run();
    watcher.stop();
    expect(st.disconnected).toBe(true);
    expect(st.classification).toBeNull();
  });

  it('runs GET /blink/context -> edit -> POST /blink/context -> classify -> POST /blink/summary and Keep changes', async () => {
    const { doc, primaryEl, cardEl, storage } = installDomHarness({ viteSupported: true });
    const postCtxCalls: BlinkContextPostRequest[] = [];
    const postSummaryCalls: BlinkSummary[] = [];
    let getCount = 0;

    const getCtx = (): BlinkContextGetResponse => {
      getCount += 1;
      return {
        supported: true,
        framework: 'react',
        buildSystem: 'vite',
        editTracking: { active: true, agents: ['claude-code'] },
        serverBaselineAt: 1_000
      };
    };

    const bridge = {
      getBlinkContext: vi.fn(async () => getCtx()),
      getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
      postBlinkContext: vi.fn(async (req: BlinkContextPostRequest): Promise<BlinkContextPostResponse> => {
        postCtxCalls.push(req);
        return {
          editedFiles: ['src/SharedCard.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        };
      }),
      postBlinkSummary: vi.fn(async (s: BlinkSummary) => {
        postSummaryCalls.push(s);
        return { ok: true };
      })
    };

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => ({
        components: ['SharedCard'],
        source: { file: 'E:/app/src/SharedCard.tsx', line: 10 },
        componentFiles: ['E:/app/src/SharedCard.tsx', 'E:/app/src/App.tsx'],
        reactKey: el.id || null
      }),
      getAnnotations: () => ({
        annotatedSelectors: ['#primary-card'],
        annotatedName: 'Primary Card'
      }),
      bridge,
      onUpdate: () => {}
    });

    // 1. Initial baseline settle
    const initial = await watcher.run();
    expect(initial.supported).toBe(true);
    expect(initial.editTrackingActive).toBe(true);
    expect(initial.storageBytes).toBeGreaterThan(0);

    // 2. Edit occurs in SharedCard -> annotated primaryCard askedFor, unannotated cardEl is side effect
    primaryEl.attributes.class = 'card featured';
    primaryEl.className = 'card featured';
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    cardEl.attributes.class = 'card featured';
    cardEl.className = 'card featured';
    cardEl.setComputed('background-color', 'rgb(219, 234, 254)');

    const afterEdit = await watcher.run({ force: true });
    expect(postCtxCalls).toHaveLength(1);
    expect(postCtxCalls[0]!.ownerFiles).toContain('src/SharedCard.tsx');
    expect(postCtxCalls[0]!.ownerFiles).toContain('src/App.tsx');
    expect(postCtxCalls[0]!.loadedStylesheets).toContain('/src/SideCard.css');
    expect(afterEdit.classification?.status).toBe('side-effects');
    expect(afterEdit.classification?.askedFor).toHaveLength(1);
    expect(afterEdit.classification?.sideEffects).toHaveLength(1);
    const sk = afterEdit.classification!.sideEffects[0]!.structuralKey;
    expect(afterEdit.peekStylesByKey[sk]).toEqual({
      'background-color': { before: 'rgb(255, 255, 255)', after: 'rgb(219, 234, 254)' }
    });
    expect(postSummaryCalls.at(-1)?.counts.sideEffects).toBe(1);

    // 3. Keep changes resets baseline and posts empty no-change summary
    const kept = await watcher.keepChanges();
    expect(kept.classification?.status).toBe('no-change');
    expect(kept.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
    expect(postSummaryCalls.at(-1)).toMatchObject({
      status: 'no-change',
      summaryLine: BLINK_TEXT.noVisibleChange,
      counts: { askedFor: 0, movedAlong: 0, sideEffects: 0, notChecked: 0 },
      findings: []
    });

    // 4. Reload fallback when sessionStorage carries { lost: true }
    storage.setItem('luci.blink.rollingBaseline', JSON.stringify({ v: 2, lost: true, route: '/', serverBaselineAt: 1_000 }));
    const watcher2 = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge,
      onUpdate: () => {}
    });
    const reloaded = await watcher2.run();
    expect(reloaded.classification?.summaryLine).toBe(BLINK_TEXT.pageReloaded);

    watcher.stop();
    watcher2.stop();
  });

  it('clears Luci performance marks and measures after each capture', async () => {
    const { doc } = installDomHarness({ viteSupported: true });
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: [],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    expect(performance.getEntriesByType('mark').filter(m => m.name.startsWith('luci:blink:'))).toHaveLength(0);
    expect(performance.getEntriesByType('measure').filter(m => m.name.startsWith('luci:blink:'))).toHaveLength(0);
    watcher.stop();
  });

  it('hidden older tab keeps oldestTabBaselineAt across bfcache pagehide, and drops out on non-persisted pagehide / bye', async () => {
    const { doc, win } = installDomHarness({ viteSupported: true });
    const local = (win as unknown as { localStorage: Storage }).localStorage;
    const listeners = new Map<string, Set<(e?: unknown) => void>>();
    (win as unknown as { addEventListener: (t: string, fn: (e?: unknown) => void) => void }).addEventListener = (t, fn) => {
      const s = listeners.get(t) ?? new Set();
      s.add(fn);
      listeners.set(t, s);
    };
    (win as unknown as { removeEventListener: (t: string, fn: (e?: unknown) => void) => void }).removeEventListener = (t, fn) => {
      listeners.get(t)?.delete(fn);
    };

    const nowMs = 500_000;
    // Hidden older tab last heartbeated 90s ago (survives > 35s, under 5m limit)
    local.setItem('luci.blink.tabBaselines', JSON.stringify({
      'older-hidden-tab': { baselineAt: 120_000, lastSeenAt: nowMs - 90_000 }
    }));

    const posted: BlinkContextPostRequest[] = [];
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      now: () => nowMs,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 400_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async req => {
          posted.push(req);
          return {
            editedFiles: [],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    await watcher.run({ force: true });
    expect(posted.at(-1)?.oldestTabBaselineAt).toBe(120_000);

    // Suppose older tab navigates into bfcache (persisted: true) -> does NOT drop out
    // And when a tab removes itself via bye (e.g. non-persisted pagehide / storage removal), oldestTabBaselineAt moves forward
    local.setItem('luci.blink.tabBaselines', JSON.stringify({}));
    await watcher.run({ force: true });
    expect(posted.at(-1)?.oldestTabBaselineAt).toBe(400_000);

    // beforeunload must NOT register a bye listener; only non-persisted pagehide removes self
    expect(listeners.has('beforeunload')).toBe(false);
    // Persisted pagehide on current watcher does NOT remove self from storage; non-persisted pagehide DOES remove self
    for (const fn of listeners.get('pagehide') ?? []) fn({ persisted: true });
    expect(JSON.parse(local.getItem('luci.blink.tabBaselines') || '{}')).not.toEqual({});
    for (const fn of listeners.get('pagehide') ?? []) fn({ persisted: false });
    expect(JSON.parse(local.getItem('luci.blink.tabBaselines') || '{}')).toEqual({});

    watcher.stop();
  });

  it('freezes on an edit record, leaves the baseline alone until the Stop, then compares once', async () => {
    const { doc, primaryEl, cardEl, storage } = installDomHarness({ viteSupported: true });
    let records: BlinkEditRecord[] = [];
    let serverNow = 5_000;
    const compares: BlinkContextPostRequest[] = [];
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => ({
        components: [el.id || 'Item'],
        source: { file: el.id === 'primary-card' ? 'E:/app/src/Primary.tsx' : 'E:/app/src/SideCard.tsx', line: 10 },
        componentFiles: [el.id === 'primary-card' ? 'E:/app/src/Primary.tsx' : 'E:/app/src/SideCard.tsx']
      }),
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true, gateStop: false },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async req => {
          if (req.mode === 'compare') compares.push(req);
          return {
            editedFiles: records.some(r => r.phase === 'post') ? ['src/SideCard.tsx'] : [],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow, records } : {})
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });
    const stored = () => storage.getItem(BLINK_ROLLING_BASELINE_KEY);

    await watcher.run();
    serverNow = 10_000;
    await watcher.run(); // quiet: no record, no change on disk
    const baseline = stored();
    expect(compares).toHaveLength(0);

    // The before-edit record is on disk by the time the page changes
    records = [{ phase: 'pre', file: 'src/SideCard.tsx', serverAt: 20_000, session: 's', toolUseId: 'a' }];
    cardEl.setComputed('background-color', 'rgb(219, 234, 254)');
    await watcher.run();
    expect(compares).toHaveLength(0);
    expect(stored()).toBe(baseline);

    records = [...records, { phase: 'post', file: 'src/SideCard.tsx', serverAt: 20_100, session: 's', toolUseId: 'a' }];
    primaryEl.setComputed('color', 'rgb(100, 100, 100)');
    await watcher.run();
    expect(compares).toHaveLength(0);
    expect(stored()).toBe(baseline);

    records = [...records, { phase: 'stop', serverAt: 24_000, session: 's' }];
    serverNow = 24_200;
    const after = await watcher.run();
    expect(compares).toHaveLength(1);
    expect(compares[0]).toMatchObject({ mode: 'compare', until: 24_000 });
    const seen = [
      ...after.classification!.askedFor,
      ...after.classification!.sideEffects,
      ...after.classification!.unattributedNotChecked
    ].map(i => i.selector);
    expect(seen).toContain('#side-card');
    // The baseline moved past the turn's records, so it isn't compared again
    await watcher.run();
    expect(compares).toHaveLength(1);

    watcher.stop();
  });

  it('waits for a record when a file changed on disk, then compares it as an outside change', async () => {
    const { doc, primaryEl } = installDomHarness({ viteSupported: true });
    let changed: string[] = [];
    const compares: BlinkContextPostRequest[] = [];
    let clock = 1_000;
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      recordPollMs: 60_000,
      diskHoldMs: 3_000,
      now: () => clock,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async req => {
          if (req.mode === 'compare') compares.push(req);
          return {
            editedFiles: [],
            externalEditedFiles: changed,
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow: 1_000, records: [] } : {})
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    changed = ['src/Primary.tsx'];
    primaryEl.setComputed('background-color', 'rgb(1, 1, 1)');
    await watcher.run();
    clock += 2_999;
    await watcher.run();
    expect(compares).toHaveLength(0);
    clock += 1;
    await watcher.run();
    expect(compares).toHaveLength(1);
    expect(compares[0]!.until).toBeUndefined();

    watcher.stop();
  });

  it('compares a before-edit record that never got an after-edit record once the pre-edit wait has passed', async () => {
    const { doc, cardEl } = installDomHarness({ viteSupported: true });
    let records: BlinkEditRecord[] = [];
    let serverNow = 5_000;
    const compares: BlinkContextPostRequest[] = [];
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true, gateStop: false },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async req => {
          if (req.mode === 'compare') compares.push(req);
          return {
            editedFiles: [],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow, records } : {})
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    // The edit was declined at a prompt: a before-edit record, and the page didn't change
    records = [{ phase: 'pre', file: 'src/SideCard.tsx', serverAt: 20_000, session: 's', toolUseId: 'a' }];
    cardEl.setComputed('background-color', 'rgb(219, 234, 254)');
    serverNow = 100_000;
    await watcher.run();
    expect(compares).toHaveLength(0);

    serverNow = 140_000;
    await watcher.run();
    expect(compares).toHaveLength(1);
    expect(compares[0]).toMatchObject({ mode: 'compare', until: 20_000 });
    // That turn is over, so it isn't compared again
    await watcher.run();
    expect(compares).toHaveLength(1);

    watcher.stop();
  });

  describe('the last saved result and the reset log', () => {
    const RESULT_KEY = `${BLINK_ROLLING_BASELINE_KEY}${BLINK_LAST_RESULT_KEY_SUFFIX}`;

    /** A page, a fake `luci serve`, and a way to start a watcher on it again, as a reload or a toolbar restart does. */
    const setup = () => {
      const env = installDomHarness({ viteSupported: true });
      const serve = { failing: false, records: [] as BlinkEditRecord[], serverNow: 1_000, compares: [] as BlinkContextPostRequest[], summaries: [] as BlinkSummary[], compareMs: 0, readBy: 0 };
      const logs: string[] = [];
      const start = (extra: { lastResultMaxChars?: number } = {}) => startBlinkWatcher({
        doc: env.doc,
        skipSettleWait: true,
        hotReloadWaitMs: 0,
        recordPollMs: 60_000,
        projectDir: 'E:/app',
        // Both cards share SharedCard; the agent was asked about the primary one
        getFrameworkDetails: async el => ({
          components: ['SharedCard'],
          source: { file: 'E:/app/src/SharedCard.tsx', line: 10 },
          componentFiles: ['E:/app/src/SharedCard.tsx', 'E:/app/src/App.tsx'],
          reactKey: el.id || null
        }),
        getAnnotations: () => ({ annotatedSelectors: ['#primary-card'], annotatedName: 'Primary Card' }),
        log: message => logs.push(message),
        ...extra,
        bridge: {
          getBlinkContext: async () => ({
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'], turnEnd: true, gateStop: false },
            serverBaselineAt: serve.serverNow
          }),
          getBlinkRecords: async () => ({ serverNow: serve.serverNow, records: serve.records }),
          postBlinkContext: async req => {
            if (req.mode === 'compare') {
              serve.compares.push(req);
              serve.readBy = Date.now();
              await new Promise(resolve => setTimeout(resolve, serve.compareMs));
            }
            return {
              editedFiles: serve.records.some(r => r.phase === 'post') ? ['src/SharedCard.tsx'] : [],
              externalEditedFiles: [],
              sharedFileEdited: null,
              singleComponentStylesheets: [],
              noRecords: false,
              guardError: serve.failing,
              editTrackingActive: true,
              ...(req.mode === 'quiet' ? { serverNow: serve.serverNow, records: serve.records } : {})
            };
          },
          postBlinkSummary: async summary => { serve.summaries.push(summary); return { ok: true }; }
        },
        onUpdate: () => {}
      });
      /** A result that isn't "No visible change": the page changed and the files couldn't be checked. */
      const showAResult = async (watcher: ReturnType<typeof start>) => {
        await watcher.run();
        env.primaryEl.setComputed('background-color', 'rgb(1, 1, 1)');
        serve.failing = true;
        const shown = await watcher.run();
        serve.failing = false;
        expect(shown.classification?.summaryLine).toBe(BLINK_TEXT.guardError);
        return shown;
      };
      return { ...env, serve, logs, start, showAResult };
    };

    it('recheck: a saved result has the time the page was read, so an edit during the compare is newer', async () => {
      const t = setup();
      t.serve.compareMs = 60;
      const watcher = t.start();
      await watcher.run();
      t.serve.records = [
        { phase: 'pre', file: 'src/SharedCard.tsx', serverAt: 20_000, toolUseId: 'a', session: 's' },
        { phase: 'post', file: 'src/SharedCard.tsx', serverAt: 20_100, toolUseId: 'a', session: 's' },
        { phase: 'stop', serverAt: 21_000, session: 's' }
      ];
      t.serve.serverNow = 22_000;
      t.primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
      await watcher.run();
      expect(t.serve.compares.length).toBeGreaterThan(0);
      expect(Date.parse(t.serve.summaries.at(-1)!.updatedAt)).toBeLessThanOrEqual(t.serve.readBy);
      watcher.stop();
    });

    it('saves a kept preview result again as finished once the turn has ended', async () => {
      const t = setup();
      const saved = () => JSON.parse(t.storage.getItem(RESULT_KEY)!) as { preview?: boolean; classification: { status: string } };
      const watcher = t.start();
      await watcher.run();
      // One edit is in, a second one has waited over 2 minutes for an answer: a preview, saved as one
      t.serve.records = [
        { phase: 'pre', file: 'src/SharedCard.tsx', serverAt: 20_000, toolUseId: 'a', session: 's' },
        { phase: 'post', file: 'src/SharedCard.tsx', serverAt: 20_100, toolUseId: 'a', session: 's' },
        { phase: 'pre', file: 'src/App.tsx', serverAt: 30_000, toolUseId: 'b', session: 's' }
      ];
      t.serve.serverNow = 30_500;
      await watcher.run();
      t.primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
      t.serve.serverNow = 150_000;
      expect((await watcher.run()).preview).toBe(true);
      expect(saved().preview).toBe(true);
      // What agents read says so too
      const previews = t.serve.summaries.length;
      expect(t.serve.summaries.at(-1)?.preview).toBe(true);

      // The page is back as it was, `luci serve` restarted without its old records, and the second edit is
      // declined: the finished turn has nothing of its own to show, so it keeps the preview's result
      t.primaryEl.setComputed('background-color', 'rgb(255, 255, 255)');
      t.serve.records = [
        { phase: 'pre', file: 'src/App.tsx', serverAt: 160_000, toolUseId: 'c', session: 's' },
        { phase: 'stop', serverAt: 161_000, session: 's' }
      ];
      t.serve.serverNow = 161_500;
      await new Promise(resolve => setTimeout(resolve, 5));
      const finishedFrom = Date.now();
      const finished = await watcher.run();
      expect(finished.classification?.status).toBe('clean');
      // It covers the finished turn, so an agent doesn't read it as older than the last edit
      expect(Date.parse(t.serve.summaries.at(-1)!.updatedAt)).toBeGreaterThanOrEqual(finishedFrom);
      expect(t.serve.summaries).toHaveLength(previews + 1);
      expect(t.serve.summaries.at(-1)).toMatchObject({ status: 'clean' });
      expect(t.serve.summaries.at(-1)).not.toHaveProperty('preview');
      expect(finished.preview).toBe(false);
      expect(saved().classification.status).toBe('clean');
      expect(saved().preview).toBeUndefined();
      watcher.stop();
    });

    it('shows the result again after a toolbar restart when no edit record came in since', async () => {
      const t = setup();
      const first = t.start();
      const shown = await t.showAResult(first);
      expect(t.storage.getItem(RESULT_KEY)).not.toBeNull();
      first.stop();

      t.logs.length = 0;
      const second = t.start();
      const again = await second.run();
      expect(again.classification?.summaryLine).toBe(BLINK_TEXT.guardError);
      expect(again.classification).toEqual(shown.classification);
      expect(again.summary).toEqual(shown.summary);
      expect(t.logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(true);
      expect(t.logs.some(line => line.includes('panel reset'))).toBe(false);
      second.stop();
    });

    it('shows the new result, not the saved one, when an edit record came in since', async () => {
      const t = setup();
      const first = t.start();
      const shown = await t.showAResult(first);
      first.stop();

      // The agent finished an edit while the toolbar was away; the page shows it
      t.serve.serverNow = 30_000;
      t.serve.records = [
        { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 20_000, session: 's', toolUseId: 'a' },
        { phase: 'post', file: 'src/SideCard.tsx', serverAt: 20_100, session: 's', toolUseId: 'a' },
        { phase: 'stop', serverAt: 24_000, session: 's' }
      ];
      t.cardEl.setComputed('background-color', 'rgb(219, 234, 254)');
      t.logs.length = 0;
      const second = t.start();
      const again = await second.run();
      expect(t.serve.compares).toHaveLength(1);
      expect(again.summary).not.toEqual(shown.summary);
      expect(t.logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(false);
      expect(JSON.parse(t.storage.getItem(RESULT_KEY)!).summary).toEqual(again.summary);
      second.stop();
    });

    it('drops the saved result and logs when the window size changed after reload with an edit record since', async () => {
      const t = setup();
      const first = t.start();
      await t.showAResult(first);
      expect(t.storage.getItem(RESULT_KEY)).not.toBeNull();
      first.stop();

      t.win.innerWidth = 1024;
      t.serve.serverNow = 30_000;
      t.serve.records = [
        { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 20_000, session: 's', toolUseId: 'a' },
        { phase: 'post', file: 'src/SideCard.tsx', serverAt: 20_100, session: 's', toolUseId: 'a' },
        { phase: 'stop', serverAt: 24_000, session: 's' }
      ];
      t.logs.length = 0;
      const second = t.start();
      const afterResize = await second.run();
      expect(afterResize.classification).toBeNull();
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      expect(
        t.logs.some(line =>
          line.includes('panel reset')
          && line.includes('the window size changed after the reload, so the saved result is not shown again')
        )
      ).toBe(true);

      const nextQuiet = await second.run();
      expect(nextQuiet.classification).toBeNull();
      expect(t.logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(false);
      second.stop();
    });

    it('drops the saved result and logs when the window size changed and settled before reload (hand test 8.3)', async () => {
      const t = setup();
      t.win.innerWidth = 1280;
      t.win.innerHeight = 900;
      const first = t.start();
      await t.showAResult(first);
      expect(JSON.parse(t.storage.getItem(RESULT_KEY)!).viewport).toEqual({ width: 1280, height: 900 });

      // Window snaps to 640x900 and settles before reload (reset-quiet updates baseline viewport without clearing lastResult)
      t.win.innerWidth = 640;
      await first.run();
      first.stop();

      // Reload at 640x900: baseline viewport already matches 640x900, but saved result viewport is 1280x900
      t.logs.length = 0;
      const second = t.start();
      const afterReload = await second.run();
      expect(afterReload.classification).toBeNull();
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      const resetLogs = t.logs.filter(line =>
        line === 'Luci Blink: panel reset on /: the window size changed after the reload, so the saved result is not shown again'
      );
      expect(resetLogs).toHaveLength(1);
      expect(t.logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(false);

      const nextQuiet = await second.run();
      expect(nextQuiet.classification).toBeNull();
      expect(t.logs.filter(line => line.includes('panel reset'))).toHaveLength(1);
      second.stop();
    });

    it("doesn't show it for another page, and says why", async () => {
      const t = setup();
      const first = t.start();
      await t.showAResult(first);
      first.stop();

      const location = t.win.location as { href: string };
      location.href = 'http://localhost:5173/other';
      t.logs.length = 0;
      const second = t.start();
      const fresh = await second.run();
      expect(fresh.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      expect(t.logs.some(line => line.includes('panel reset on /other') && line.includes('another page'))).toBe(true);
      second.stop();
    });

    it('forgets it on Keep changes, and says why', async () => {
      const t = setup();
      const first = t.start();
      await t.showAResult(first);
      t.logs.length = 0;
      const kept = await first.keepChanges();
      expect(kept.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      expect(t.logs.some(line => line.includes('panel reset') && line.includes('Keep changes'))).toBe(true);
      first.stop();
    });

    it('says why the panel is fresh after a restart when no result was saved, and on a first load', async () => {
      const t = setup();
      const first = t.start();
      await first.run();
      expect(t.logs.some(line => line.includes('panel reset') && line.includes('no saved baseline in this tab'))).toBe(true);
      first.stop();

      t.logs.length = 0;
      const second = t.start();
      const fresh = await second.run();
      expect(fresh.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
      expect(t.logs.some(line => line.includes('panel reset') && line.includes('no result was saved for this page'))).toBe(true);
      second.stop();
    });

    it('says why when the page reloaded and the saved baseline was lost', async () => {
      const t = setup();
      const first = t.start();
      await t.showAResult(first);
      first.stop();

      t.storage.setItem(BLINK_ROLLING_BASELINE_KEY, JSON.stringify({ v: 2, lost: true, route: '/', serverBaselineAt: 1_000 }));
      t.logs.length = 0;
      const second = t.start();
      const reloaded = await second.run();
      expect(reloaded.classification?.summaryLine).toBe(BLINK_TEXT.pageReloaded);
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      expect(t.logs.some(line => line.includes('panel reset') && line.includes('no baseline to compare with'))).toBe(true);
      second.stop();
    });

    /** An agent turn that changed one card: a compare result with style peeks. */
    const compareATurn = async (t: ReturnType<typeof setup>, watcher: ReturnType<ReturnType<typeof setup>['start']>) => {
      await watcher.run();
      t.serve.serverNow = 30_000;
      t.serve.records = [
        { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 20_000, session: 's', toolUseId: 'a' },
        { phase: 'post', file: 'src/SideCard.tsx', serverAt: 20_100, session: 's', toolUseId: 'a' },
        { phase: 'stop', serverAt: 24_000, session: 's' }
      ];
      for (const el of [t.primaryEl, t.cardEl]) {
        el.attributes.class = 'card featured';
        el.className = 'card featured';
        el.setComputed('background-color', 'rgb(219, 234, 254)');
      }
      const shown = await watcher.run();
      expect(shown.classification?.status).toBe('side-effects');
      return shown;
    };

    it('leaves the style peeks out of the saved result when it is over the size limit, and says so', async () => {
      const first = setup();
      const whole = await compareATurn(first, first.start());
      const full = first.storage.getItem(RESULT_KEY)!;
      expect(full).not.toBeNull();
      expect(Object.keys(whole.peekStylesByKey).length).toBeGreaterThan(0);
      expect(Object.keys(JSON.parse(full).peekStylesByKey).length).toBeGreaterThan(0);

      const second = setup();
      const limited = second.start({ lastResultMaxChars: full.length - 1 });
      await compareATurn(second, limited);
      const saved = JSON.parse(second.storage.getItem(RESULT_KEY)!);
      expect(saved.peekStylesByKey).toEqual({});
      expect(saved.classification.status).not.toBe('no-change');
      expect(second.logs.some(line => line.includes('style peeks were left out'))).toBe(true);
    });

    it('is not saved when it is over the size limit even without the style peeks, and says so', async () => {
      const t = setup();
      const watcher = t.start({ lastResultMaxChars: 100 });
      await compareATurn(t, watcher);
      expect(t.storage.getItem(RESULT_KEY)).toBeNull();
      expect(t.logs.some(line => line.includes('so it was not saved'))).toBe(true);
      watcher.stop();
    });

    it('keeps working, and says so, when sessionStorage refuses the saved result', async () => {
      const t = setup();
      const setItem = t.storage.setItem.bind(t.storage);
      t.storage.setItem = (key: string, value: string) => {
        if (key === RESULT_KEY) throw new Error('quota');
        setItem(key, value);
      };
      const first = t.start();
      const shown = await t.showAResult(first);
      expect(shown.classification?.summaryLine).toBe(BLINK_TEXT.guardError);
      expect(t.logs.some(line => line.includes('refused'))).toBe(true);
      first.stop();
    });
  });

  it("says once that it couldn't check the files, and keeps the baseline, when a page changes with no record", async () => {
    const { doc, primaryEl, storage } = installDomHarness({ viteSupported: true });
    let failing = false;
    const summaries: unknown[] = [];
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      recordPollMs: 60_000,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async req => {
          expect(req.mode).toBe('quiet');
          return {
            editedFiles: [],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: failing,
            editTrackingActive: true,
            serverNow: 1_000,
            records: []
          };
        },
        postBlinkSummary: async body => {
          summaries.push(body);
          return { ok: true };
        }
      },
      onUpdate: () => {}
    });

    await watcher.run();
    const baseline = storage.getItem(BLINK_ROLLING_BASELINE_KEY);
    failing = true;
    // No visible change: nothing to say
    const unchanged = await watcher.run();
    expect(unchanged.classification?.summaryLine).not.toBe(BLINK_TEXT.guardError);

    primaryEl.setComputed('background-color', 'rgb(1, 1, 1)');
    const first = await watcher.run();
    expect(first.classification?.summaryLine).toBe(BLINK_TEXT.guardError);
    expect(summaries).toHaveLength(1);

    primaryEl.setComputed('background-color', 'rgb(2, 2, 2)');
    await watcher.run();
    expect(summaries).toHaveLength(1);
    expect(storage.getItem(BLINK_ROLLING_BASELINE_KEY)).toBe(baseline);

    watcher.stop();
  });

  it('resets route only when pathname changes (not on query-only or #anchor changes)', async () => {
    const { doc, win } = installDomHarness({ viteSupported: true });
    const loc = win.location as { pathname: string; search: string; hash: string; href: string };
    const listeners = new Map<string, Set<() => void>>();
    (win as unknown as { addEventListener: (t: string, fn: () => void) => void }).addEventListener = (t, fn) => {
      const s = listeners.get(t) ?? new Set();
      s.add(fn);
      listeners.set(t, s);
    };
    (win as unknown as { removeEventListener: (t: string, fn: () => void) => void }).removeEventListener = (t, fn) => {
      listeners.get(t)?.delete(fn);
    };
    const pushCalls: string[] = [];
    const fakeHistory = {
      pushState: (_s: unknown, _t: string, url: string) => {
        pushCalls.push(url);
        const u = new URL(url, 'http://localhost:5173');
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
        loc.href = u.toString();
      },
      replaceState: (_s: unknown, _t: string, url: string) => {
        const u = new URL(url, 'http://localhost:5173');
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
        loc.href = u.toString();
      }
    };
    (win as Record<string, unknown>).history = fakeHistory;

    let getCount = 0;
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => {
          getCount += 1;
          return {
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'] },
            serverBaselineAt: 1_000
          };
        },
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: [],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    const initial = await watcher.run();
    expect(initial.classification?.status).toBe('no-change');
    expect(getCount).toBe(1);

    // Query-only change and #anchor change do NOT reset classification
    (win.history as typeof fakeHistory).pushState({}, '', '/?filter=open');
    expect(watcher.getState().classification?.status).toBe('no-change');
    (win.history as typeof fakeHistory).pushState({}, '', '/?filter=open#top');
    for (const fn of listeners.get('hashchange') ?? []) fn();
    expect(watcher.getState().classification?.status).toBe('no-change');

    // Pathname change DOES clear classification and trigger route reset
    (win.history as typeof fakeHistory).pushState({}, '', '/dashboard');
    expect(watcher.getState().classification).toBeNull();

    watcher.stop();
  });

  it('resets on a "#/" hash route change (HashRouter), not on a plain #anchor', async () => {
    const { doc, win } = installDomHarness({ viteSupported: true });
    const loc = win.location as { pathname: string; search: string; hash: string; href: string };
    const go = (url: string) => {
      const u = new URL(url, 'http://localhost:5173');
      loc.pathname = u.pathname;
      loc.search = u.search;
      loc.hash = u.hash;
      loc.href = u.toString();
    };
    go('/#/a');
    (win as Record<string, unknown>).history = {
      pushState: (_s: unknown, _t: string, url: string) => go(url),
      replaceState: (_s: unknown, _t: string, url: string) => go(url)
    };
    const history = () => win.history as { pushState(s: unknown, t: string, url: string): void };

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: [],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    history().pushState({}, '', '/#/b');
    expect(watcher.getState().classification).toBeNull();
    await watcher.run();
    history().pushState({}, '', '/page');
    await watcher.run(); // the quiet new baseline
    await watcher.run({ force: true }); // a result to keep
    history().pushState({}, '', '/page#section');
    expect(watcher.getState().classification?.status).toBe('no-change');

    watcher.stop();
  });

  it('marks page activity only after two quiet refreshes in a row, never for being added or changing once', async () => {
    const { doc, primaryEl, cardEl, body, storage } = installDomHarness({ viteSupported: true });
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: [],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });
    const quietIds = () => {
      const stored = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!);
      if (!stored || 'lost' in stored) throw new Error('no baseline');
      return stored.elements.filter(e => e.animatedQuiet).map(e => e.selector).sort();
    };

    await watcher.run();
    const added = Object.assign(Object.create(Object.getPrototypeOf(cardEl)), cardEl);
    added.attributes = { id: 'added-card', class: 'card', 'aria-label': 'Added Card' };
    added.id = 'added-card';
    added.children = [];
    added.childNodes = [];
    added.setRect(20, 360, 300, 120);
    body.appendChild(added);
    primaryEl.setComputed('background-color', 'rgb(1, 1, 1)');
    await watcher.run();
    expect(quietIds()).toEqual([]);

    primaryEl.setComputed('background-color', 'rgb(2, 2, 2)');
    await watcher.run();
    expect(quietIds()).toEqual(['#primary-card']);

    await watcher.run(); // unchanged: the streak starts again
    expect(quietIds()).toEqual([]);

    watcher.stop();
  });

  it('capped page does after-pass work only for locked keys and keeps the same element set before and after', async () => {
    const { doc, primaryEl, cardEl, body } = installDomHarness({ viteSupported: true });
    // Add a 3rd eligible element by cloning structure from cardEl
    const extraEl = Object.assign(Object.create(Object.getPrototypeOf(cardEl)), cardEl);
    extraEl.attributes = { id: 'extra-card', class: 'card' };
    extraEl.id = 'extra-card';
    extraEl.textContent = 'Extra';
    extraEl.children = [];
    extraEl.childNodes = [];
    extraEl.setRect(20, 1200, 300, 120); // below fold
    body.appendChild(extraEl);

    const detailCallsByPass: string[][] = [];
    let currentPass: string[] = [];
    const bridge = {
      getBlinkContext: async () => ({
        supported: true,
        framework: 'react',
        buildSystem: 'vite',
        editTracking: { active: true, agents: ['claude'] },
        serverBaselineAt: 1_000
      }),
      getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
      postBlinkContext: async () => ({
        editedFiles: ['src/Primary.tsx'],
        externalEditedFiles: [],
        sharedFileEdited: null,
        singleComponentStylesheets: [],
        noRecords: false,
        guardError: false,
        editTrackingActive: true
      }),
      postBlinkSummary: async () => ({ ok: true })
    };

    const watcher = startBlinkWatcher({
      doc,
      elementCap: 2,
      skipSettleWait: true,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => {
        currentPass.push(el.id || el.tagName);
        return {
          components: [el.id || 'Item'],
          source: { file: 'E:/app/src/Primary.tsx', line: 10 },
          componentFiles: ['E:/app/src/Primary.tsx']
        };
      },
      bridge,
      onUpdate: () => {}
    });

    await watcher.run();
    detailCallsByPass.push(currentPass);
    currentPass = [];

    // Mutate locked element and run compare: unlocked element (extra-card) must NOT have getFrameworkDetails called in after-pass
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    const after = await watcher.run({ force: true });
    detailCallsByPass.push(currentPass);

    expect(detailCallsByPass[0]).toHaveLength(2);
    expect(detailCallsByPass[1]).toEqual(detailCallsByPass[0]);
    expect(detailCallsByPass[1]).not.toContain('extra-card');
    expect(after.classification?.partlyChecked).toBe(true);
    expect(after.classification?.coverageLine).toBe('Checked 2 of 3 elements (the rest are below the fold).');

    watcher.stop();
  });

  it('resolves note selector via querySelectorDeep and climbs from uncaptured child to nearest captured ancestor', async () => {
    const { doc, primaryEl, MockElement } = installDomHarness({ viteSupported: true });
    // Uncaptured inline formatting child <b> inside primaryEl
    const boldChild = new MockElement('b', {}, {}, 'Important');
    boldChild.ownerDocument = doc;
    boldChild.setRect(20, 40, 80, 20);
    primaryEl.appendChild(boldChild);

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['Card'],
        source: { file: 'E:/app/src/Card.tsx', line: 5 },
        componentFiles: ['E:/app/src/Card.tsx']
      }),
      getAnnotations: () => ({
        annotatedSelectors: ['#primary-card > b'],
        annotatedName: 'Important'
      }),
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: ['src/Card.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    const after = await watcher.run({ force: true });
    expect(after.classification?.askedFor.map(a => a.selector)).toEqual(['#primary-card']);
    expect(after.classification?.status).toBe('clean');
    watcher.stop();
  });

  it('does not mark an ancestor when a noted eligible element is skipped by the cap', async () => {
    const { doc, body, primaryEl, cardEl, MockElement } = installDomHarness({ viteSupported: true });
    // Put an eligible child inside primaryEl that falls below the fold and over elementCap = 3
    const overCapChild = new MockElement('div', { id: 'over-cap-item' }, {}, 'Over cap');
    overCapChild.ownerDocument = doc;
    overCapChild.setRect(20, 1200, 120, 30);
    primaryEl.appendChild(overCapChild);

    const watcher = startBlinkWatcher({
      doc,
      elementCap: 2, // captures primary-card and side-card (both in viewport); skips over-cap-item (below fold)
      skipSettleWait: true,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => ({
        components: [el.id || 'Item'],
        source: { file: el.id === 'over-cap-item' ? 'E:/app/src/OverCap.tsx' : 'E:/app/src/Card.tsx', line: 5 },
        componentFiles: [el.id === 'over-cap-item' ? 'E:/app/src/OverCap.tsx' : 'E:/app/src/Card.tsx']
      }),
      getAnnotations: () => ({
        annotatedSelectors: ['#over-cap-item'],
        annotatedName: 'Over cap'
      }),
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: ['src/OverCap.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    const after = await watcher.run({ force: true });
    expect(after.classification?.askedFor).toEqual([]);
    expect(after.classification?.status).not.toBe('clean');
    expect(after.classification?.unattributedNotChecked.map(u => u.selector)).toContain('#primary-card');
    void body;
    void cardEl;
    watcher.stop();
  });

  it('uses one cached pass for cheap unique selectors: unique safe #id vs parent > tag:nth-of-type(n) for duplicate ids and id-less siblings', async () => {
    const { doc, body, primaryEl, cardEl, storage, MockElement } = installDomHarness({ viteSupported: true });
    // Two elements with duplicate ids and two elements without ids
    const dupA = new MockElement('div', { id: 'dup-id' }, {}, 'Dup A');
    dupA.ownerDocument = doc;
    dupA.setRect(0, 0, 100, 30);
    const dupB = new MockElement('div', { id: 'dup-id' }, {}, 'Dup B');
    dupB.ownerDocument = doc;
    dupB.setRect(0, 40, 100, 30);
    const plain1 = new MockElement('article', {}, {}, 'Plain 1');
    plain1.ownerDocument = doc;
    plain1.setRect(0, 80, 100, 30);
    const plain2 = new MockElement('article', {}, {}, 'Plain 2');
    plain2.ownerDocument = doc;
    plain2.setRect(0, 120, 100, 30);
    body.appendChild(dupA);
    body.appendChild(dupB);
    body.appendChild(plain1);
    body.appendChild(plain2);

    let idQueryCount = 0;
    const origQsa = doc.querySelectorAll.bind(doc);
    (doc as unknown as { querySelectorAll: (s: string) => NodeListOf<Element> }).querySelectorAll = (sel: string) => {
      if (sel === '[id]') idQueryCount += 1;
      return origQsa(sel);
    };

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: [],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    // Only one '[id]' pass per snapshot
    expect(idQueryCount).toBe(1);
    const stored = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!);
    if (!stored || 'lost' in stored) throw new Error('expected stored baseline');
    const selectors = stored.elements.map(e => e.selector);
    expect(selectors).toContain('#primary-card');
    expect(selectors).toContain('#side-card');
    expect(selectors).not.toContain('#dup-id');
    expect(selectors).toContain('body > div:nth-of-type(1)');
    expect(selectors).toContain('body > div:nth-of-type(2)');
    expect(selectors).toContain('body > article:nth-of-type(1)');
    expect(selectors).toContain('body > article:nth-of-type(2)');
    expect(new Set(selectors).size).toBe(selectors.length);
    void primaryEl;
    void cardEl;
    watcher.stop();
  });

  it('emits state and saves lastResult before resolveNotesForBaseline finishes in compareAgainstBaseline', async () => {
    const { doc, primaryEl, storage } = installDomHarness({ viteSupported: true });
    let annCall = 0;
    let releasePostCompareNotes: (() => void) | null = null;
    const events: string[] = [];

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['Card'],
        source: { file: 'E:/app/src/Card.tsx', line: 5 },
        componentFiles: ['E:/app/src/Card.tsx']
      }),
      getAnnotations: async () => {
        annCall += 1;
        // 1st call: initial baseline; 2nd call: buildAnnotationInput; 3rd call: post-compare resolveNotesForBaseline
        if (annCall === 3) {
          events.push('resolveNotes:start');
          await new Promise<void>(resolve => {
            releasePostCompareNotes = () => {
              events.push('resolveNotes:end');
              resolve();
            };
          });
        }
        return {
          annotatedSelectors: ['#primary-card'],
          annotatedName: 'Primary Card'
        };
      },
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'] },
          serverBaselineAt: 1_000
        }),
        getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
        postBlinkContext: async () => ({
          editedFiles: ['src/Card.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: (next) => {
        if (next.classification?.status === 'clean') {
          events.push('emitState:clean');
          expect(storage.getItem(`${BLINK_ROLLING_BASELINE_KEY}${BLINK_LAST_RESULT_KEY_SUFFIX}`)).toBeNull();
        }
      }
    });

    await watcher.run();
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    const runPromise = watcher.run({ force: true });

    await vi.waitFor(() => {
      expect(releasePostCompareNotes).not.toBeNull();
    });
    expect(events).toContain('emitState:clean');
    expect(storage.getItem(`${BLINK_ROLLING_BASELINE_KEY}${BLINK_LAST_RESULT_KEY_SUFFIX}`)).not.toBeNull();
    expect(events.indexOf('emitState:clean')).toBeLessThan(events.indexOf('resolveNotes:start'));

    releasePostCompareNotes!();
    await runPromise;
    expect(events).toEqual(['emitState:clean', 'resolveNotes:start', 'resolveNotes:end']);
    watcher.stop();
  });

  it('B3: 120s preview keeps turn-start baseline and note resolution, then final Stop compares all edits from turn start', async () => {
    const { doc, primaryEl, cardEl, storage } = installDomHarness({ viteSupported: true });
    let serverNow = 1_000;
    let records: BlinkEditRecord[] = [];
    let annCalls = 0;
    const compareCalls: Array<{ baselineAt: number; until?: number }> = [];

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      now: () => serverNow,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => {
        const isPrimary = el.id === 'primary-card';
        return {
          components: [isPrimary ? 'PrimaryCard' : 'SideCard'],
          source: { file: isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx', line: 5 },
          componentFiles: [isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx']
        };
      },
      getAnnotations: () => {
        annCalls += 1;
        return { annotatedSelectors: ['#primary-card'], annotatedName: 'Primary Card' };
      },
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async (req) => {
          if (req.mode === 'compare') compareCalls.push({ baselineAt: req.baselineAt, until: req.until });
          const until = req.until ?? Number.POSITIVE_INFINITY;
          const editedFiles = [...new Set(
            records
              .filter(r => r.serverAt >= req.baselineAt - BLINK_GUARD_MARGIN_MS && r.phase === 'post' && r.serverAt <= until)
              .map(r => r.file!)
          )];
          return {
            editedFiles,
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow, records } : {})
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    expect(annCalls).toBe(1);

    // Edit 1 finishes, then Edit 2 stalls at permission prompt >= 120s
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'a', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'a', session: 's' },
      { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 30_000, toolUseId: 'b', session: 's' }
    ];
    serverNow = 30_500;
    await watcher.run(); // freezes at open turn before DOM mutates
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    serverNow = 150_000;

    const preview = await watcher.run();
    expect(preview.classification?.status).toBe('clean');
    expect(preview.classification?.askedFor.map(a => a.selector)).toEqual(['#primary-card']);
    // Turn-start baseline and note resolution must remain untouched during preview
    expect(preview.serverBaselineAt).toBe(1_000);
    const storedAfterPreview = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!);
    expect(storedAfterPreview && !('lost' in storedAfterPreview) ? storedAfterPreview.serverBaselineAt : null).toBe(1_000);
    // buildAnnotationInput ran once (annCalls === 2); resolveNotesForBaseline must NOT have run (would make annCalls === 3)
    expect(annCalls).toBe(2);
    expect(compareCalls).toEqual([{ baselineAt: 1_000, until: 30_000 }]);

    // Repeated run while still at the same preview point must stay frozen and not re-compare
    await watcher.run();
    expect(compareCalls).toHaveLength(1);

    // User approves Edit 2 and turn ends with Stop
    cardEl.setComputed('background-color', 'rgb(220, 252, 231)');
    records = [
      ...records,
      { phase: 'post', file: 'src/SideCard.tsx', serverAt: 151_000, toolUseId: 'b', session: 's' },
      { phase: 'stop', serverAt: 152_000, session: 's' }
    ];
    serverNow = 152_500;

    const finalState = await watcher.run();
    expect(compareCalls).toHaveLength(2);
    expect(compareCalls[1]).toEqual({ baselineAt: 1_000, until: 152_000 });
    expect(finalState.serverBaselineAt).toBeGreaterThan(152_000);
    expect(finalState.classification?.askedFor.map(a => a.selector)).toEqual(['#primary-card', '#side-card']);
    expect(finalState.classification?.status).toBe('clean');
    expect(annCalls).toBe(4);
    watcher.stop();
  });

  it('B3 (hand test 7.2): denied edit past 120s closes with edited: false, then a hand save is reported', async () => {
    const { doc, primaryEl } = installDomHarness({ viteSupported: true });
    let serverNow = 1_000;
    let records: BlinkEditRecord[] = [];
    let externalFiles: string[] = [];

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      diskHoldMs: 0,
      now: () => serverNow,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['PrimaryCard'],
        source: { file: 'E:/app/src/PrimaryCard.tsx', line: 5 },
        componentFiles: ['E:/app/src/PrimaryCard.tsx']
      }),
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async (req) => ({
          editedFiles: [],
          externalEditedFiles: req.mode === 'quiet' || req.mode === 'compare' ? externalFiles : [],
          sharedFileEdited: null,
          singleComponentStylesheets: ['src/PrimaryCard.css'],
          singleComponentSheetImporters: { 'src/PrimaryCard.css': 'src/PrimaryCard.tsx' },
          noRecords: false,
          guardError: false,
          editTrackingActive: true,
          ...(req.mode === 'quiet' ? { serverNow, records } : {})
        }),
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();

    // Denied edit: pre only, no post, no Stop, past 120s
    records = [{ phase: 'pre', file: 'src/PrimaryCard.css', serverAt: 20_000, toolUseId: 'a', session: 's' }];
    serverNow = 140_500;
    const afterDenied = await watcher.run();
    expect(afterDenied.classification?.status).toBe('no-change');
    expect(afterDenied.serverBaselineAt).toBeGreaterThan(20_000);

    // Hand save outside any turn
    externalFiles = ['src/PrimaryCard.css'];
    primaryEl.setComputed('background-color', 'rgb(254, 226, 226)');
    serverNow = 142_000;
    await watcher.run(); // enters disk hold (0 ms)
    const afterHandSave = await watcher.run();
    expect(afterHandSave.classification?.status).toBe('not-checked');
    expect(afterHandSave.classification?.externalNotChecked[0]?.message).toBe(
      BLINK_TEXT.changedOutsideAgent(1, 'src/PrimaryCard.css')
    );
    watcher.stop();
  });

  it('B4: same-size mid-turn reload shows reload line while open, then compares normally at Stop without no-change fallback', async () => {
    const { doc, win, primaryEl, storage } = installDomHarness({ viteSupported: true });
    let serverNow = 1_000;
    let records: BlinkEditRecord[] = [];
    const bridge = {
      getBlinkContext: async () => ({
        supported: true,
        framework: 'react',
        buildSystem: 'vite',
        editTracking: { active: true, agents: ['claude'], turnEnd: true },
        serverBaselineAt: serverNow
      }),
      getBlinkRecords: async () => ({ serverNow, records }),
      postBlinkContext: async (req: BlinkContextPostRequest) => ({
        editedFiles: req.mode === 'compare' && records.some(r => r.phase === 'post') ? ['src/PrimaryCard.tsx'] : [],
        externalEditedFiles: [],
        sharedFileEdited: null,
        singleComponentStylesheets: [],
        noRecords: false,
        guardError: false,
        editTrackingActive: true,
        ...(req.mode === 'quiet' ? { serverNow, records } : {})
      }),
      postBlinkSummary: async () => ({ ok: true })
    };

    const first = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['PrimaryCard'],
        source: { file: 'E:/app/src/PrimaryCard.tsx', line: 5 },
        componentFiles: ['E:/app/src/PrimaryCard.tsx']
      }),
      bridge,
      onUpdate: () => {}
    });
    await first.run();
    first.stop();

    // Reload mid-turn at same viewport (1280x800), with no visual diff at Stop (tests no fallback)
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'a', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'a', session: 's' }
    ];
    serverNow = 21_000;
    (win as Record<string, unknown>).performance = { getEntriesByType: () => [{ type: 'reload' }] };

    const second = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['PrimaryCard'],
        source: { file: 'E:/app/src/PrimaryCard.tsx', line: 5 },
        componentFiles: ['E:/app/src/PrimaryCard.tsx']
      }),
      bridge,
      onUpdate: () => {}
    });

    const whileOpen = await second.run();
    expect(whileOpen.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    // Stop arrives with no page change: no-change result must show, NOT the reload fallback
    records = [...records, { phase: 'stop', serverAt: 22_000, session: 's' }];
    serverNow = 22_500;
    const afterStopNoDiff = await second.run();
    expect(afterStopNoDiff.classification?.status).toBe('no-change');
    expect(afterStopNoDiff.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
    second.stop();

    // Repeat with an actual DOM diff surviving across reload -> compares normally and shows Asked for
    const third = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['PrimaryCard'],
        source: { file: 'E:/app/src/PrimaryCard.tsx', line: 5 },
        componentFiles: ['E:/app/src/PrimaryCard.tsx']
      }),
      bridge,
      onUpdate: () => {}
    });
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 30_000, toolUseId: 'b', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 30_100, toolUseId: 'b', session: 's' }
    ];
    serverNow = 30_500;
    await third.run(); // reload while open
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    records = [...records, { phase: 'stop', serverAt: 31_000, session: 's' }];
    serverNow = 31_500;
    const afterStopWithDiff = await third.run();
    expect(afterStopWithDiff.classification?.status).toBe('clean');
    expect(afterStopWithDiff.classification?.askedFor.map(a => a.selector)).toEqual(['#primary-card']);
    expect(storage.getItem(BLINK_ROLLING_BASELINE_KEY)).not.toBeNull();
    third.stop();
  });

  it('B4: lost baseline on mid-turn reload (missing, lost: true, or resize) shows reload line while open and after Stop, while resize without reload keeps today behaviour', async () => {
    const { doc, win, storage } = installDomHarness({ viteSupported: true });
    let serverNow = 1_000;
    let records: BlinkEditRecord[] = [];
    const bridge = {
      getBlinkContext: async () => ({
        supported: true,
        framework: 'react',
        buildSystem: 'vite',
        editTracking: { active: true, agents: ['claude'], turnEnd: true },
        serverBaselineAt: serverNow
      }),
      getBlinkRecords: async () => ({ serverNow, records }),
      postBlinkContext: async () => ({
        editedFiles: ['src/PrimaryCard.tsx'],
        externalEditedFiles: [],
        sharedFileEdited: null,
        singleComponentStylesheets: [],
        noRecords: false,
        guardError: false,
        editTrackingActive: true,
        serverNow,
        records
      }),
      postBlinkSummary: async () => ({ ok: true })
    };

    const start = () => startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      projectDir: 'E:/app',
      getFrameworkDetails: async () => ({
        components: ['PrimaryCard'],
        source: { file: 'E:/app/src/PrimaryCard.tsx', line: 5 },
        componentFiles: ['E:/app/src/PrimaryCard.tsx']
      }),
      bridge,
      onUpdate: () => {}
    });

    // 1. Resize with NO reload keeps today's behaviour (no reload line while open or after Stop)
    const w1 = start();
    await w1.run();
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 10_000, toolUseId: 'a', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 10_100, toolUseId: 'a', session: 's' }
    ];
    serverNow = 10_500;
    await w1.run(); // freezes turn
    (win as unknown as { innerWidth: number }).innerWidth = 640;
    const resizedOpen = await w1.run();
    expect(resizedOpen.classification?.summaryLine).not.toBe(BLINK_TEXT.pageReloadedDuringTurn);
    expect(resizedOpen.serverBaselineAt).toBe(1_000);
    records = [...records, { phase: 'stop', serverAt: 11_000, session: 's' }];
    serverNow = 11_500;
    const resizedStopped = await w1.run();
    expect(resizedStopped.classification?.summaryLine).not.toBe(BLINK_TEXT.pageReloadedDuringTurn);
    w1.stop();

    // 2. Missing stored baseline on mid-turn reload (navigation type reload)
    (win as unknown as { innerWidth: number }).innerWidth = 1280;
    (win as Record<string, unknown>).performance = { getEntriesByType: () => [{ type: 'reload' }] };
    storage.removeItem(BLINK_ROLLING_BASELINE_KEY);
    records = [
      ...records,
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'b', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'b', session: 's' }
    ];
    serverNow = 20_500;
    const w2 = start();
    const missingOpen = await w2.run();
    expect(missingOpen.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    expect(missingOpen.serverBaselineAt).toBe(11_000 + BLINK_GUARD_MARGIN_MS + 1);
    records = [...records, { phase: 'stop', serverAt: 21_000, session: 's' }];
    serverNow = 21_500;
    const missingStop = await w2.run();
    expect(missingStop.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    w2.stop();

    // 3. Stored baseline has { lost: true } on mid-turn reload
    storage.setItem(BLINK_ROLLING_BASELINE_KEY, JSON.stringify({ v: 2, lost: true, route: '/', serverBaselineAt: 26_001 }));
    records = [
      ...records,
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 30_000, toolUseId: 'c', session: 's' }
    ];
    serverNow = 30_500;
    const w3 = start();
    const lostOpen = await w3.run();
    expect(lostOpen.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    records = [
      ...records,
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 30_800, toolUseId: 'c', session: 's' },
      { phase: 'stop', serverAt: 31_000, session: 's' }
    ];
    serverNow = 31_500;
    const lostStop = await w3.run();
    expect(lostStop.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    w3.stop();
  });

  it('B5: flags missed page update (even with DOM change or >250 resources), skips poll compares, compares once on late update, and Keep changes ends state', async () => {
    const { doc, win, primaryEl, storage } = installDomHarness({ viteSupported: true });
    let poCallback: ((list: { getEntries: () => { name: string; startTime?: number }[] }) => void) | null = null;
    class MockPerformanceObserver {
      constructor(cb: (list: { getEntries: () => { name: string; startTime?: number }[] }) => void) {
        poCallback = cb;
      }
      observe() {}
      takeRecords() { return []; }
      disconnect() {}
    }
    (win as Record<string, unknown>).PerformanceObserver = MockPerformanceObserver;

    let serverNow = 1_000;
    let records: BlinkEditRecord[] = [];
    const compareCalls: Array<{ baselineAt: number; until?: number }> = [];
    const summaries: BlinkSummary[] = [];

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      debounceMs: 10,
      stylesheetFollowupMs: 10,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      now: () => serverNow,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => {
        const isPrimary = el.id === 'primary-card';
        return {
          components: [isPrimary ? 'PrimaryCard' : 'SideCard'],
          source: { file: isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx', line: 5 },
          componentFiles: [isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx']
        };
      },
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async (req) => {
          if (req.mode === 'compare') compareCalls.push({ baselineAt: req.baselineAt, until: req.until });
          const until = req.until ?? Number.POSITIVE_INFINITY;
          const editedFiles = [...new Set(
            records
              .filter(r => r.serverAt >= req.baselineAt - BLINK_GUARD_MARGIN_MS && r.phase === 'post' && r.serverAt <= until)
              .map(r => r.file!)
          )];
          return {
            editedFiles,
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: ['src/SideCard.css'],
            singleComponentSheetImporters: { 'src/SideCard.css': 'src/SideCard.tsx' },
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow, records } : {})
          };
        },
        postBlinkSummary: async summary => { summaries.push(summary); return { ok: true }; }
      },
      onUpdate: () => {}
    });

    await watcher.run();
    // Simulate >250 resource entries plus PrimaryCard.tsx loaded on the page
    const bulkEntries = Array.from({ length: 260 }, (_, i) => ({
      name: `http://localhost:5173/src/chunk-${i}.js`,
      startTime: performance.now()
    }));
    poCallback!({
      getEntries: () => [...bulkEntries, { name: 'http://localhost:5173/src/PrimaryCard.tsx', startTime: performance.now() }]
    });

    // Turn 1: PrimaryCard.tsx edited, unrelated DOM diff occurs, but no ?t= update arrives
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'p1', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'p1', session: 's' },
      { phase: 'stop', serverAt: 20_200, session: 's' }
    ];
    serverNow = 20_500;
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');

    const missed = await watcher.run();
    expect(missed.classification?.status).toBe('not-checked');
    expect(missed.classification?.summaryLine).toBe(BLINK_TEXT.editedPageDidNotUpdate('src/PrimaryCard.tsx'));
    expect(missed.serverBaselineAt).toBe(1_000);
    // What agents read isn't final either: the page may still update
    expect(summaries.at(-1)).toMatchObject({ status: 'not-checked', preview: true });
    const storedBeforeLate = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!);
    expect(storedBeforeLate && !('lost' in storedBeforeLate) ? storedBeforeLate.serverBaselineAt : null).toBe(1_000);
    expect(compareCalls).toHaveLength(1);

    // Subsequent poll runs while unupdatedTurnThrough matches do not re-compare
    await watcher.run();
    await watcher.run();
    expect(compareCalls).toHaveLength(1);

    // Late update: ?t=n fetch arrives via PerformanceObserver -> compares once against turn-start baseline
    poCallback!({
      getEntries: () => [{ name: 'http://localhost:5173/src/PrimaryCard.tsx?t=99999', startTime: performance.now() + 10 }]
    });
    await vi.waitFor(() => {
      expect(compareCalls).toHaveLength(2);
      expect(watcher.getState().classification?.status).toBe('clean');
    });
    expect(compareCalls[1]).toEqual({ baselineAt: 1_000, until: 20_200 });
    const afterLate = watcher.getState();
    expect(afterLate.classification?.status).toBe('clean');
    expect(summaries.at(-1)).toMatchObject({ status: 'clean' });
    expect(summaries.at(-1)).not.toHaveProperty('preview');
    expect(afterLate.classification?.askedFor.map(a => a.selector)).toEqual(['#primary-card']);
    expect(afterLate.serverBaselineAt).toBeGreaterThan(20_200);

    // Turn 2: SideCard.css edited with no update, then Keep changes advances past unupdatedTurnThrough
    records = [
      ...records,
      { phase: 'pre', file: 'src/SideCard.css', serverAt: 40_000, toolUseId: 's1', session: 's' },
      { phase: 'post', file: 'src/SideCard.css', serverAt: 40_100, toolUseId: 's1', session: 's' },
      { phase: 'stop', serverAt: 40_200, session: 's' }
    ];
    serverNow = 40_500;
    const missedCss = await watcher.run();
    expect(missedCss.classification?.summaryLine).toBe(BLINK_TEXT.editedPageDidNotUpdate('src/SideCard.css'));
    expect(compareCalls).toHaveLength(3);

    const kept = await watcher.keepChanges();
    expect(kept.classification?.status).toBe('no-change');
    expect(kept.serverBaselineAt).toBeGreaterThan(40_200 + BLINK_GUARD_MARGIN_MS);
    await watcher.run();
    expect(compareCalls).toHaveLength(3);
    watcher.stop();
  });

  it('B5: applies same update check in B3 120s preview and triggers once on style[data-vite-dev-id] mutation, while !resourceObserver keeps today behaviour', async () => {
    const { doc, win, cardEl } = installDomHarness({ viteSupported: true });
    let moCallback: ((records: MutationRecord[]) => void) | null = null;
    const prevMO = globalThis.MutationObserver;
    class MockMutationObserver {
      constructor(cb: (records: MutationRecord[]) => void) {
        moCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    (globalThis as { MutationObserver?: unknown }).MutationObserver = MockMutationObserver;

    try {
      class MockPerformanceObserver {
        observe() {}
        takeRecords() { return []; }
        disconnect() {}
      }
      (win as Record<string, unknown>).PerformanceObserver = MockPerformanceObserver;

      let serverNow = 1_000;
      let records: BlinkEditRecord[] = [];
      const compareCalls: Array<{ baselineAt: number; until?: number }> = [];

      const watcher = startBlinkWatcher({
        doc,
        skipSettleWait: true,
        debounceMs: 10,
        stylesheetFollowupMs: 10,
        hotReloadWaitMs: 0,
        recordPollMs: 60_000,
        now: () => serverNow,
        projectDir: 'E:/app',
        getFrameworkDetails: async () => ({
          components: ['SideCard'],
          source: { file: 'E:/app/src/SideCard.tsx', line: 5 },
          componentFiles: ['E:/app/src/SideCard.tsx']
        }),
        bridge: {
          getBlinkContext: async () => ({
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'], turnEnd: true },
            serverBaselineAt: serverNow
          }),
          getBlinkRecords: async () => ({ serverNow, records }),
          postBlinkContext: async (req) => {
            if (req.mode === 'compare') compareCalls.push({ baselineAt: req.baselineAt, until: req.until });
            const until = req.until ?? Number.POSITIVE_INFINITY;
            const editedFiles = [...new Set(
              records
                .filter(r => r.serverAt >= req.baselineAt - BLINK_GUARD_MARGIN_MS && r.phase === 'post' && r.serverAt <= until)
                .map(r => r.file!)
            )];
            return {
              editedFiles,
              externalEditedFiles: [],
              sharedFileEdited: null,
              singleComponentStylesheets: ['src/SideCard.css'],
              singleComponentSheetImporters: { 'src/SideCard.css': 'src/SideCard.tsx' },
              noRecords: false,
              guardError: false,
              editTrackingActive: true,
              ...(req.mode === 'quiet' ? { serverNow, records } : {})
            };
          },
          postBlinkSummary: async () => ({ ok: true })
        },
        onUpdate: () => {}
      });

      await watcher.run();
      records = [
        { phase: 'pre', file: 'src/SideCard.css', serverAt: 20_000, toolUseId: 'a', session: 's' },
        { phase: 'post', file: 'src/SideCard.css', serverAt: 20_100, toolUseId: 'a', session: 's' },
        { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 30_000, toolUseId: 'b', session: 's' }
      ];
      serverNow = 150_000;
      const preview = await watcher.run();
      expect(preview.classification?.summaryLine).toBe(BLINK_TEXT.editedPageDidNotUpdate('src/SideCard.css'));
      expect(preview.serverBaselineAt).toBe(1_000);
      expect(compareCalls).toHaveLength(1);

      // Polling while still in preview unupdated state must not re-compare
      await watcher.run();
      expect(compareCalls).toHaveLength(1);

      // Late style[data-vite-dev-id] update (new CSS text, as Vite writes it) triggers one preview compare
      // against turn-start baseline
      cardEl.setComputed('background-color', 'rgb(220, 252, 231)');
      const styleEl = doc.querySelector('style[data-vite-dev-id]')!;
      styleEl.textContent = '.side-card { background-color: rgb(220, 252, 231); }';
      moCallback!([{
        type: 'childList',
        target: styleEl,
        addedNodes: [] as unknown as NodeList,
        removedNodes: [] as unknown as NodeList,
        previousSibling: null,
        nextSibling: null,
        attributeName: null,
        attributeNamespace: null,
        oldValue: null
      }]);
      await vi.waitFor(() => {
        expect(compareCalls).toHaveLength(2);
        expect(watcher.getState().classification?.status).toBe('clean');
      }, { timeout: 2_000, interval: 10 });
      expect(watcher.getState().classification?.askedFor.map(a => a.selector)).toEqual(['#side-card']);
      watcher.stop();

      // Environment without resourceObserver keeps today's behaviour
      const noSignalHarness = installDomHarness({ viteSupported: true });
      (noSignalHarness.win as Record<string, unknown>).PerformanceObserver = undefined;
      let noSignalRecords: BlinkEditRecord[] = [];
      const noSignalWatcher = startBlinkWatcher({
        doc: noSignalHarness.doc,
        skipSettleWait: true,
        hotReloadWaitMs: 0,
        recordPollMs: 60_000,
        now: () => 20_500,
        projectDir: 'E:/app',
        bridge: {
          getBlinkContext: async () => ({
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'], turnEnd: true },
            serverBaselineAt: 1_000
          }),
          getBlinkRecords: async () => ({ serverNow: 20_500, records: noSignalRecords }),
          postBlinkContext: async () => ({
            editedFiles: ['src/SideCard.css'],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: ['src/SideCard.css'],
            singleComponentSheetImporters: { 'src/SideCard.css': 'src/SideCard.tsx' },
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            serverNow: 20_500,
            records: noSignalRecords
          }),
          postBlinkSummary: async () => ({ ok: true })
        },
        onUpdate: () => {}
      });
      await noSignalWatcher.run();
      noSignalRecords = [
        { phase: 'pre', file: 'src/SideCard.css', serverAt: 20_000, toolUseId: 'x', session: 's' },
        { phase: 'post', file: 'src/SideCard.css', serverAt: 20_100, toolUseId: 'x', session: 's' },
        { phase: 'stop', serverAt: 20_200, session: 's' }
      ];
      const noSignalRes = await noSignalWatcher.run();
      expect(noSignalRes.classification?.status).toBe('no-change');
      expect(noSignalRes.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
      noSignalWatcher.stop();
    } finally {
      (globalThis as { MutationObserver?: unknown }).MutationObserver = prevMO;
    }
  });

  it('B8: emits mid-turn stopped line after 120s only when an edit finished, keeps turn-start baseline frozen, and recovers on Keep changes or next turn', async () => {
    const { doc, primaryEl, cardEl } = installDomHarness({ viteSupported: true });
    let records: BlinkEditRecord[] = [];
    let serverNow = 1_000;
    const compareCalls: { baselineAt: number; until?: number }[] = [];
    const updates: (string | null)[] = [];

    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      now: () => serverNow,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => {
        const isPrimary = el.id === 'primary-card';
        return {
          components: [isPrimary ? 'PrimaryCard' : 'SideCard'],
          source: { file: isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx', line: 5 },
          componentFiles: [isPrimary ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx']
        };
      },
      getAnnotations: () => ({ annotatedSelectors: ['#primary-card'], annotatedName: 'Primary Card' }),
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records }),
        postBlinkContext: async (req) => {
          if (req.mode !== 'quiet') {
            compareCalls.push({ baselineAt: req.baselineAt, ...(req.until !== undefined ? { until: req.until } : {}) });
          }
          return {
            editedFiles: req.mode === 'quiet' ? [] : ['src/PrimaryCard.tsx', 'src/SideCard.tsx'],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            ...(req.mode === 'quiet' ? { serverNow, records } : {})
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: (s) => updates.push(s.classification?.summaryLine ?? null)
    });

    await watcher.run();

    // 1. Shell-only turn past 120s must NOT emit mid-turn stopped
    records = [{ phase: 'pre', serverAt: 5_000, agent: 'claude', tool: 'PowerShell', session: 's' }];
    serverNow = 130_000;
    const shellOnlyState = await watcher.run();
    expect(shellOnlyState.classification?.status).toBe('no-change');
    expect(compareCalls).toHaveLength(0);

    // 2. Edit finishes, then PowerShell pre arrives, then user presses Esc -> 120s wait expires
    records = [
      ...records,
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 131_000, toolUseId: 'p1', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 131_100, toolUseId: 'p1', session: 's' },
      { phase: 'pre', serverAt: 132_000, agent: 'claude', tool: 'PowerShell', session: 's' }
    ];
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    serverNow = 251_999;
    const beforeWait = await watcher.run();
    expect(beforeWait.classification?.status).toBe('no-change');

    updates.length = 0;
    serverNow = 252_000;
    const stalled = await watcher.run();
    expect(stalled.classification?.status).toBe('not-checked');
    expect(stalled.classification?.changesNotChecked).toBe(true);
    expect(stalled.classification?.summaryLine).toBe(BLINK_TEXT.midTurnStopped);
    expect(stalled.serverBaselineAt).toBe(130_000);
    expect(compareCalls).toHaveLength(0);

    // Repeated polls while stalled do not re-emit
    await watcher.run();
    expect(updates).toHaveLength(1);

    // 3. Starting a next turn and finishing with Stop compares both turns from the turn-start baseline (130_000)
    records = [
      ...records,
      { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 260_000, toolUseId: 's1', session: 's' },
      { phase: 'post', file: 'src/SideCard.tsx', serverAt: 260_100, toolUseId: 's1', session: 's' },
      { phase: 'stop', serverAt: 260_200, session: 's' }
    ];
    cardEl.setComputed('background-color', 'rgb(220, 252, 231)');
    serverNow = 260_300;
    const finalState = await watcher.run();
    expect(compareCalls).toEqual([{ baselineAt: 130_000, until: 260_200 }]);
    expect(finalState.classification?.status).toBe('clean');
    expect(finalState.classification?.askedFor.map(a => a.selector).sort()).toEqual(['#primary-card', '#side-card']);

    // 4. Stalled again, then Keep changes clears to no-change without re-freezing
    records = [
      ...records,
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 300_000, toolUseId: 'p2', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 300_100, toolUseId: 'p2', session: 's' }
    ];
    serverNow = 420_200;
    const stalled2 = await watcher.run();
    expect(stalled2.classification?.summaryLine).toBe(BLINK_TEXT.midTurnStopped);

    const kept = await watcher.keepChanges();
    expect(kept.classification?.status).toBe('no-change');
    expect(kept.classification?.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
    await watcher.run();
    expect(watcher.getState().classification?.status).toBe('no-change');
    watcher.stop();
  });

  it('B8: Stop in the same turn after 125s clears mid-turn line and compares from turn start; reload while stalled shows reload-during-turn line', async () => {
    const { doc, win, primaryEl, storage } = installDomHarness({ viteSupported: true });
    let records: BlinkEditRecord[] = [];
    let serverNow = 1_000;
    const compareCalls: { baselineAt: number; until?: number }[] = [];
    const bridge = {
      getBlinkContext: async () => ({
        supported: true,
        framework: 'react',
        buildSystem: 'vite',
        editTracking: { active: true, agents: ['claude'], turnEnd: true },
        serverBaselineAt: serverNow
      }),
      getBlinkRecords: async () => ({ serverNow, records }),
      postBlinkContext: async (req: BlinkContextPostRequest) => {
        if (req.mode !== 'quiet') {
          compareCalls.push({ baselineAt: req.baselineAt, ...(req.until !== undefined ? { until: req.until } : {}) });
        }
        return {
          editedFiles: req.mode === 'quiet' ? [] : ['src/PrimaryCard.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true,
          ...(req.mode === 'quiet' ? { serverNow, records } : {})
        };
      },
      postBlinkSummary: async () => ({ ok: true })
    };
    const start = () => startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      now: () => serverNow,
      projectDir: 'E:/app',
      getFrameworkDetails: async (el) => ({
        components: [el.id === 'primary-card' ? 'PrimaryCard' : 'SideCard'],
        source: { file: el.id === 'primary-card' ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx', line: 5 },
        componentFiles: [el.id === 'primary-card' ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx']
      }),
      getAnnotations: () => ({ annotatedSelectors: ['#primary-card'], annotatedName: 'Primary Card' }),
      bridge,
      onUpdate: () => {}
    });

    // 1. Edit, then command, then 125s -> mid-turn line -> Stop in the same turn compares from turn start
    const w1 = start();
    await w1.run();
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 10_000, toolUseId: 'p1', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 10_100, toolUseId: 'p1', session: 's' },
      { phase: 'pre', serverAt: 11_000, agent: 'claude', tool: 'PowerShell', session: 's' }
    ];
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    serverNow = 136_000;
    const stalled = await w1.run();
    expect(stalled.classification?.summaryLine).toBe(BLINK_TEXT.midTurnStopped);
    expect(compareCalls).toHaveLength(0);

    records = [...records, { phase: 'stop', serverAt: 137_000, session: 's' }];
    serverNow = 137_100;
    const afterSameTurnStop = await w1.run();
    expect(compareCalls).toEqual([{ baselineAt: 1_000, until: 137_000 }]);
    expect(afterSameTurnStop.classification?.status).toBe('clean');
    expect(afterSameTurnStop.classification?.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    w1.stop();

    // 2. Reload while mid-turn line shows emits pageReloadedDuringTurn
    storage.clear();
    primaryEl.setComputed('background-color', 'rgb(255, 255, 255)');
    serverNow = 200_000;
    records = [];
    const w2 = start();
    await w2.run();
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 210_000, toolUseId: 'p2', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 210_100, toolUseId: 'p2', session: 's' },
      { phase: 'pre', serverAt: 211_000, agent: 'claude', tool: 'PowerShell', session: 's' }
    ];
    primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
    serverNow = 336_000;
    const stalled2 = await w2.run();
    expect(stalled2.classification?.summaryLine).toBe(BLINK_TEXT.midTurnStopped);
    w2.stop();

    (win as Record<string, unknown>).performance = { getEntriesByType: () => [{ type: 'reload' }] };
    const w2AfterReload = start();
    const afterReload = await w2AfterReload.run();
    expect(afterReload.classification?.status).toBe('not-checked');
    expect(afterReload.classification?.summaryLine).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    w2AfterReload.stop();
  });

  it('B6: includes sharedPageChanges in blink.json summary with shared-file reason and builds peek styles for each row', () => {
    const { primaryEl, cardEl } = installDomHarness({ viteSupported: true });
    const beforePrimary = {
      structuralKey: 'k-primary',
      parentKey: 'root',
      name: 'PrimaryButton',
      selector: '#primary-btn',
      sourceFile: 'src/PrimaryButton.tsx',
      ownerFiles: ['src/PrimaryButton.tsx'],
      rect: { left: 0, top: 0, width: 100, height: 32 },
      domOrder: 1,
      declared: {},
      styles: { 'background-color': 'rgb(36, 87, 122)' },
      classes: [],
      attributes: {},
      ownText: primaryEl.textContent ?? 'Save'
    };
    const beforeCard = {
      structuralKey: 'k-card',
      parentKey: 'root',
      name: 'Card',
      selector: '#side-card',
      sourceFile: 'src/SideCard.tsx',
      ownerFiles: ['src/SideCard.tsx'],
      rect: { left: 0, top: 40, width: 200, height: 80 },
      domOrder: 2,
      declared: {},
      styles: { color: 'rgb(17, 24, 39)' },
      classes: [],
      attributes: {},
      ownText: cardEl.textContent ?? 'Card'
    };
    const result: BlinkClassificationResult = {
      status: 'not-checked',
      summaryLine: BLINK_TEXT.sharedFileEdited('src/tokens.css'),
      changesNotChecked: true,
      partlyChecked: false,
      canShowCleanLine: false,
      sideEffects: [],
      askedFor: [],
      movedAlong: [],
      externalNotChecked: [],
      unattributedNotChecked: [],
      sharedPageChanges: [
        { name: 'PrimaryButton', selector: '#primary-btn', structuralKey: 'k-primary', sourceFile: 'src/PrimaryButton.tsx' },
        { name: 'Card', selector: '#side-card', structuralKey: 'k-card', sourceFile: 'src/SideCard.tsx' }
      ]
    };

    const summary = buildBlinkSummaryPayload(result, 'http://localhost:5173/');
    expect(summary.counts).toEqual({ askedFor: 0, movedAlong: 0, sideEffects: 0, notChecked: 2 });
    expect(summary.findings).toEqual([
      {
        bucket: 'not-checked',
        name: 'PrimaryButton',
        selector: '#primary-btn',
        sourceFile: 'src/PrimaryButton.tsx',
        reason: 'Changes not checked: a shared file was edited (src/tokens.css)',
        insideCount: 0
      },
      {
        bucket: 'not-checked',
        name: 'Card',
        selector: '#side-card',
        sourceFile: 'src/SideCard.tsx',
        reason: 'Changes not checked: a shared file was edited (src/tokens.css)',
        insideCount: 0
      }
    ]);

    const peek = buildPeekStylesMap(
      result,
      [beforePrimary, beforeCard],
      [
        { ...beforePrimary, styles: { 'background-color': 'rgb(154, 52, 18)' } },
        { ...beforeCard, styles: { color: 'rgb(154, 52, 18)' } }
      ]
    );
    expect(peek['k-primary']).toEqual({
      'background-color': { before: 'rgb(36, 87, 122)', after: 'rgb(154, 52, 18)' }
    });
    expect(peek['k-card']).toEqual({
      color: { before: 'rgb(17, 24, 39)', after: 'rgb(154, 52, 18)' }
    });
  });

  it('A1: packs and unpacks untracedDeclared (including ::before pseudo-element entries) without adding unreadable traced props', () => {
    const base = makeElementState({
      structuralKey: 'k-untraced',
      declared: {
        color: { value: 'rgb(17, 24, 39)', rule: { sheetFile: 'src/Card.css', ruleText: '.card { color: rgb(17, 24, 39); }' } }
      },
      untracedDeclared: {
        filter: { value: 'blur(2px)', rule: { sheetFile: 'src/Card.css', ruleText: '.card { filter: blur(2px); }' } },
        '::before::content': { value: '"New"', rule: { sheetFile: 'src/Card.css', ruleText: '.card::before { content: "New"; }' } }
      },
      interactionProps: ['opacity']
    });
    const packed = packRollingBaseline({
      version: 1,
      route: '/',
      serverBaselineAt: 1000,
      allReadable: false,
      viewport: { width: 1280, height: 800 },
      sheetRules: {},
      elements: [base]
    });
    expect(packed.withinLimit).toBe(true);
    const unpacked = unpackRollingBaseline(packed.json, '/');
    expect(unpacked && !('lost' in unpacked)).toBe(true);
    if (!unpacked || 'lost' in unpacked) return;
    const restored = unpacked.elements[0]!;
    expect(restored.interactionProps).toEqual(['opacity']);
    expect(restored.untracedDeclared).toEqual(base.untracedDeclared);
    expect(Object.keys(restored.untracedDeclared ?? {}).sort()).toEqual(['::before::content', 'filter']);
  });

  it('A2: packRollingBaselineChunked and buildPeekStylesMapChunked match synchronous outputs across yields', async () => {
    const beforeEls: BlinkElementState[] = [];
    const afterEls: BlinkElementState[] = [];
    for (let i = 0; i < 2000; i++) {
      const k = `k-${i}`;
      const b = makeElementState({
        structuralKey: k,
        selector: `#item-${i}`,
        domOrder: i,
        styles: { color: 'rgb(17, 24, 39)', 'background-color': 'rgb(255, 255, 255)' }
      });
      beforeEls.push(b);
      afterEls.push(i % 20 === 0 ? { ...b, styles: { ...b.styles, color: 'rgb(37, 99, 235)' } } : b);
    }

    const baseline: BlinkStoredBaseline = {
      version: 1,
      route: '/',
      serverBaselineAt: 1000,
      allReadable: true,
      viewport: { width: 1280, height: 800 },
      sheetRules: { 'src/Card.css': ['.card { color: rgb(17, 24, 39); }'] },
      elements: afterEls
    };
    const syncPack = packRollingBaseline(baseline, 10_000_000);
    let packYields = 0;
    const asyncPack = await packRollingBaselineChunked(baseline, 10_000_000, {
      chunkMs: 1,
      yieldFn: async () => {
        packYields += 1;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    });
    expect(asyncPack).toEqual(syncPack);
    expect(packYields).toBeGreaterThanOrEqual(1);

    const mockResult: BlinkClassificationResult = {
      status: 'clean',
      summaryLine: BLINK_TEXT.cleanSummary,
      changesNotChecked: false,
      partlyChecked: false,
      canShowCleanLine: true,
      sideEffects: [],
      askedFor: afterEls.filter((_, i) => i % 20 === 0).map(e => ({
        name: e.name,
        selector: e.selector,
        sourceFile: e.sourceFile,
        structuralKey: e.structuralKey
      })),
      movedAlong: [],
      externalNotChecked: [],
      unattributedNotChecked: []
    };
    const syncPeek = buildPeekStylesMap(mockResult, beforeEls, afterEls);
    let peekYields = 0;
    const asyncPeek = await buildPeekStylesMapChunked(mockResult, beforeEls, afterEls, undefined, undefined, {
      chunkMs: 1,
      yieldFn: async () => {
        peekYields += 1;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    });
    expect(asyncPeek).toEqual(syncPeek);
    expect(peekYields).toBeGreaterThanOrEqual(1);
  });

  it('A2: aborts sessionStorage write when resetSeq changes during packRollingBaselineChunked', async () => {
    const { doc, storage } = installDomHarness({ viteSupported: true });
    let records: BlinkEditRecord[] = [];
    let watcherRef: ReturnType<typeof startBlinkWatcher> | null = null;
    const setItemSpy = vi.spyOn(storage, 'setItem');
    let interruptDuringNextPack = false;

    let contextServerBaselineAt = 1_000;
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      hotReloadWaitMs: 0,
      recordPollMs: 60_000,
      chunkMs: 1,
      now: () => 20_000,
      projectDir: 'E:/app',
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: contextServerBaselineAt
        }),
        getBlinkRecords: async () => ({ serverNow: 20_000, records }),
        postBlinkContext: async () => ({
          editedFiles: ['src/PrimaryCard.tsx'],
          externalEditedFiles: [],
          sharedFileEdited: null,
          singleComponentStylesheets: [],
          noRecords: false,
          guardError: false,
          editTrackingActive: true,
          serverNow: 20_000,
          records
        }),
        postBlinkSummary: async () => {
          if (interruptDuringNextPack) {
            interruptDuringNextPack = false;
            contextServerBaselineAt = 30_000;
            setItemSpy.mockClear();
            setTimeout(() => {
              void watcherRef?.keepChanges();
            }, 0);
          }
          return { ok: true };
        }
      },
      onUpdate: () => {}
    });
    watcherRef = watcher;

    await watcher.run();
    const initialBaselineRaw = storage.getItem(BLINK_ROLLING_BASELINE_KEY);
    expect(initialBaselineRaw).not.toBeNull();

    contextServerBaselineAt = 20_000;
    records = [
      { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 10_000, toolUseId: 'p1', session: 's' },
      { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 10_100, toolUseId: 'p1', session: 's' },
      { phase: 'stop', serverAt: 10_200, session: 's' }
    ];
    interruptDuringNextPack = true;
    await watcher.run();
    // Stale compare was aborted before writing to sessionStorage; wait a tick for keepChanges to settle
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    const afterKeep = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!, '/');
    expect(afterKeep && !('lost' in afterKeep) && afterKeep.serverBaselineAt).toBe(30_000);
    watcher.stop();
  });

  for (const kind of ['font', 'stylesheet'] as const) {
    it(`a ${kind} that finishes while Blink takes its first baseline is in the baseline soon after`, async () => {
      const { doc, cardEl, storage } = installDomHarness({ viteSupported: true });
      const fontListeners = new Set<() => void>();
      const loadListeners = new Set<(e: Event) => void>();
      const target = doc as unknown as Record<string, unknown>;
      target.fonts = {
        ready: Promise.resolve(),
        addEventListener: (_type: string, fn: () => void) => fontListeners.add(fn),
        removeEventListener: (_type: string, fn: () => void) => fontListeners.delete(fn)
      };
      const add = (target.addEventListener as (...args: unknown[]) => void).bind(doc);
      target.addEventListener = (type: string, fn: (e: Event) => void, ...rest: unknown[]) => {
        if (type === 'load') loadListeners.add(fn);
        else add(type, fn, ...rest);
      };
      const watcher = startBlinkWatcher({
        doc,
        skipSettleWait: true,
        debounceMs: 5,
        recordPollMs: 60_000,
        now: () => 1_000,
        bridge: {
          getBlinkContext: async () => ({
            supported: true, framework: 'react', buildSystem: 'vite', editTracking: { active: true, agents: ['claude'], turnEnd: true }, serverBaselineAt: 1_000
          }),
          getBlinkRecords: async () => ({ serverNow: 1_000, records: [] }),
          postBlinkContext: async () => ({
            editedFiles: [], externalEditedFiles: [], sharedFileEdited: null, singleComponentStylesheets: [],
            noRecords: false, guardError: false, editTrackingActive: true, serverNow: 1_000, records: []
          }),
          postBlinkSummary: async () => ({ ok: true })
        },
        onUpdate: () => {}
      });
      // It finishes right after the first baseline measured the card
      const card = cardEl as unknown as { getBoundingClientRect(): DOMRect };
      const measure = card.getBoundingClientRect.bind(cardEl);
      let finished = false;
      card.getBoundingClientRect = () => {
        const rect = measure();
        if (!finished) {
          finished = true;
          queueMicrotask(() => {
            cardEl.setRect(20, 224, 300, 120);
            if (kind === 'font') for (const fn of fontListeners) fn();
            else {
              const link = Object.assign(Object.create(Element.prototype) as Element, {
                tagName: 'LINK', localName: 'link', getAttribute: (name: string) => (({ rel: 'stylesheet', href: '/late.css' }) as Record<string, string>)[name] ?? null
              });
              for (const fn of loadListeners) fn({ target: link } as unknown as Event);
            }
          });
        }
        return rect;
      };
      await watcher.run();
      expect(finished).toBe(true);
      await vi.waitFor(() => {
        const saved = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!, '/');
        expect(saved && !('lost' in saved) && saved.elements.find(e => e.selector === '#side-card')?.rect.top).toBe(224);
      });
      watcher.stop();
    });
  }

  it('A4: refreshes baseline quietly when document.fonts fires loadingdone after initial settle', async () => {
    const { doc, cardEl, storage } = installDomHarness({ viteSupported: true });
    const fontListeners = new Set<() => void>();
    (doc as unknown as Record<string, unknown>).fonts = {
      ready: new Promise(() => {}),
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'loadingdone') fontListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === 'loadingdone') fontListeners.delete(fn);
      }
    };

    let serverNow = 1_000;
    let compareCalls = 0;
    const watcher = startBlinkWatcher({
      doc,
      skipSettleWait: true,
      debounceMs: 5,
      fontsCapMs: 5,
      recordPollMs: 60_000,
      now: () => serverNow,
      projectDir: 'E:/app',
      bridge: {
        getBlinkContext: async () => ({
          supported: true,
          framework: 'react',
          buildSystem: 'vite',
          editTracking: { active: true, agents: ['claude'], turnEnd: true },
          serverBaselineAt: serverNow
        }),
        getBlinkRecords: async () => ({ serverNow, records: [] }),
        postBlinkContext: async (req) => {
          if (req.mode === 'compare') compareCalls += 1;
          return {
            editedFiles: [],
            externalEditedFiles: [],
            sharedFileEdited: null,
            singleComponentStylesheets: [],
            noRecords: false,
            guardError: false,
            editTrackingActive: true,
            serverNow,
            records: []
          };
        },
        postBlinkSummary: async () => ({ ok: true })
      },
      onUpdate: () => {}
    });

    await watcher.run();
    expect(fontListeners.size).toBe(1);
    const initial = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!, '/');
    expect(initial && !('lost' in initial) && initial.elements.find(e => e.selector === '#side-card')?.rect.top).toBe(200);

    // Font finishes loading after 3 s: metrics shift without a DOM mutation
    cardEl.setRect(20, 224, 300, 120);
    serverNow = 5_000;
    for (const fn of fontListeners) fn();

    await vi.waitFor(() => {
      const updated = unpackRollingBaseline(storage.getItem(BLINK_ROLLING_BASELINE_KEY)!, '/');
      expect(updated && !('lost' in updated) && updated.serverBaselineAt).toBe(5_000);
      expect(updated && !('lost' in updated) && updated.elements.find(e => e.selector === '#side-card')?.rect.top).toBe(224);
    });
    expect(compareCalls).toBe(0);

    watcher.stop();
    expect(fontListeners.size).toBe(0);
  });

  it('B5 follow-up: skips fetch/xmlhttprequest for loadedModules, preserves post-snapshot updates across compare & quiet refresh, and resets hotReloadDeadline', async () => {
    const { doc, primaryEl, cardEl } = installDomHarness({ viteSupported: true });
    let poCallback: ((list: { getEntries: () => Array<{ name: string; startTime: number; initiatorType?: string }> }) => void) | null = null;
    class MockPerformanceObserver {
      constructor(cb: (list: { getEntries: () => Array<{ name: string; startTime: number; initiatorType?: string }> }) => void) {
        poCallback = cb;
      }
      observe() {}
      takeRecords() { return []; }
      disconnect() {}
    }
    const prevPO = (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver;
    (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver = MockPerformanceObserver;

    try {
      let records: BlinkEditRecord[] = [];
      let serverNow = 1_000;
      const seenLoadedModules: string[][] = [];
      let onCompareSummary: (() => void) | null = null;
      let onQuietCheck: (() => void) | null = null;

      const watcher = startBlinkWatcher({
        doc,
        skipSettleWait: true,
        hotReloadWaitMs: 0,
        recordPollMs: 60_000,
        now: () => serverNow,
        projectDir: 'E:/app',
        getFrameworkDetails: async (el) => ({
          components: [el.id === 'primary-card' ? 'PrimaryCard' : 'SideCard'],
          source: { file: el.id === 'primary-card' ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx', line: 5 },
          componentFiles: [el.id === 'primary-card' ? 'E:/app/src/PrimaryCard.tsx' : 'E:/app/src/SideCard.tsx']
        }),
        getAnnotations: () => ({ annotatedSelectors: ['#primary-card'], annotatedName: 'Primary Card' }),
        bridge: {
          getBlinkContext: async () => ({
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'], turnEnd: true },
            serverBaselineAt: serverNow
          }),
          getBlinkRecords: async () => ({ serverNow, records }),
          postBlinkContext: async (req) => {
            if (req.mode === 'quiet') {
              onQuietCheck?.();
              onQuietCheck = null;
            } else {
              seenLoadedModules.push([...(req.loadedModules ?? [])]);
            }
            const until = req.until ?? Number.POSITIVE_INFINITY;
            const editedFiles = [...new Set(
              records
                .filter(r => r.serverAt >= req.baselineAt - BLINK_GUARD_MARGIN_MS && r.phase === 'post' && r.serverAt <= until)
                .map(r => r.file!)
            )];
            return {
              editedFiles: req.mode === 'quiet' ? [] : editedFiles,
              externalEditedFiles: [],
              sharedFileEdited: null,
              singleComponentStylesheets: [],
              noRecords: false,
              guardError: false,
              editTrackingActive: true,
              ...(req.mode === 'quiet' ? { serverNow, records } : {})
            };
          },
          postBlinkSummary: async () => {
            onCompareSummary?.();
            onCompareSummary = null;
            return { ok: true };
          }
        },
        onUpdate: () => {}
      });

      await watcher.run();
      poCallback!({
        getEntries: () => [
          { name: 'http://localhost:5173/src/PrimaryCard.tsx', startTime: performance.now(), initiatorType: 'script' },
          { name: 'http://localhost:5173/src/SideCard.tsx', startTime: performance.now(), initiatorType: 'script' },
          { name: 'http://localhost:5173/src/FetchedApi.tsx', startTime: performance.now(), initiatorType: 'fetch' },
          { name: 'http://localhost:5173/src/XhrAsset.tsx', startTime: performance.now(), initiatorType: 'xmlhttprequest' }
        ]
      });

      // 1. Compare race: Turn 1 compares PrimaryCard; while compare finishes, Turn 2's SideCard.tsx?t=2 arrives
      records = [
        { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 5_000, toolUseId: 'p1', session: 's' },
        { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 5_100, toolUseId: 'p1', session: 's' },
        { phase: 'stop', serverAt: 5_200, session: 's' }
      ];
      serverNow = 5_500;
      poCallback!({
        getEntries: () => [{ name: 'http://localhost:5173/src/PrimaryCard.tsx?t=10', startTime: performance.now() + 0.1 }]
      });
      primaryEl.setComputed('background-color', 'rgb(219, 234, 254)');
      onCompareSummary = () => {
        poCallback!({
          getEntries: () => [{ name: 'http://localhost:5173/src/SideCard.tsx?t=20', startTime: performance.now() + 5 }]
        });
      };
      const t1 = await watcher.run();
      expect(t1.classification?.status).toBe('clean');
      expect(seenLoadedModules[0]).toEqual(['/src/PrimaryCard.tsx', '/src/SideCard.tsx']);

      // Turn 2's SideCard.tsx update was NOT wiped by Turn 1's resetTurnState
      records = [
        ...records,
        { phase: 'pre', file: 'src/SideCard.tsx', serverAt: 10_000, toolUseId: 's1', session: 's' },
        { phase: 'post', file: 'src/SideCard.tsx', serverAt: 10_100, toolUseId: 's1', session: 's' },
        { phase: 'stop', serverAt: 10_200, session: 's' }
      ];
      serverNow = 10_500;
      cardEl.setComputed('background-color', 'rgb(220, 252, 231)');
      const t2 = await watcher.run();
      expect(seenLoadedModules).toHaveLength(2);
      expect(t2.classification?.summaryLine).not.toContain("didn't update");
      expect(t2.classification?.status).toBe('clean');
      expect(t2.classification?.askedFor.map(a => a.selector)).toEqual(['#side-card']);

      // 2. Quiet-refresh race: an update arriving after quietSnap is taken survives quiet resetTurnState
      onQuietCheck = () => {
        poCallback!({
          getEntries: () => [{ name: 'http://localhost:5173/src/PrimaryCard.tsx?t=30', startTime: performance.now() + 5 }]
        });
      };
      serverNow = 15_000;
      await watcher.run();
      records = [
        ...records,
        { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'p2', session: 's' },
        { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'p2', session: 's' },
        { phase: 'stop', serverAt: 20_200, session: 's' }
      ];
      serverNow = 20_500;
      primaryEl.setComputed('background-color', 'rgb(254, 226, 226)');
      const t3 = await watcher.run();
      expect(t3.classification?.status).toBe('clean');
      expect(t3.classification?.summaryLine).not.toContain("didn't update");
      watcher.stop();

      // 3. hotReloadDeadline resets to null when newer records clear unupdatedTurnThrough
      const hrHarness = installDomHarness({ viteSupported: true });
      let clockMs = 1_000;
      let hrRecords: BlinkEditRecord[] = [];
      let hrCompares = 0;
      let hrPoCb: ((list: { getEntries: () => Array<{ name: string; startTime: number }> }) => void) | null = null;
      (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver = class {
        constructor(cb: (list: { getEntries: () => Array<{ name: string; startTime: number }> }) => void) { hrPoCb = cb; }
        observe() {}
        takeRecords() { return []; }
        disconnect() {}
      };
      const hrWatcher = startBlinkWatcher({
        doc: hrHarness.doc,
        skipSettleWait: true,
        hotReloadWaitMs: 2_000,
        recordPollMs: 60_000,
        now: () => clockMs,
        projectDir: 'E:/app',
        bridge: {
          getBlinkContext: async () => ({
            supported: true,
            framework: 'react',
            buildSystem: 'vite',
            editTracking: { active: true, agents: ['claude'], turnEnd: true },
            serverBaselineAt: clockMs
          }),
          getBlinkRecords: async () => ({ serverNow: clockMs, records: hrRecords }),
          postBlinkContext: async (req) => {
            if (req.mode === 'compare') hrCompares += 1;
            const until = req.until ?? Number.POSITIVE_INFINITY;
            const editedFiles = [...new Set(
              hrRecords
                .filter(r => r.serverAt >= req.baselineAt - BLINK_GUARD_MARGIN_MS && r.phase === 'post' && r.serverAt <= until)
                .map(r => r.file!)
            )];
            return {
              editedFiles: req.mode === 'quiet' ? [] : editedFiles,
              externalEditedFiles: [],
              sharedFileEdited: null,
              singleComponentStylesheets: [],
              noRecords: false,
              guardError: false,
              editTrackingActive: true,
              ...(req.mode === 'quiet' ? { serverNow: clockMs, records: hrRecords } : {})
            };
          },
          postBlinkSummary: async () => ({ ok: true })
        },
        onUpdate: () => {}
      });
      await hrWatcher.run();
      hrPoCb!({ getEntries: () => [{ name: 'http://localhost:5173/src/PrimaryCard.tsx', startTime: performance.now() }] });

      // Turn 1 misses update past hotReloadWaitMs (2000ms) -> sets unupdatedTurnThrough = 10_200
      hrRecords = [
        { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 10_000, toolUseId: 'h1', session: 's' },
        { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 10_100, toolUseId: 'h1', session: 's' },
        { phase: 'stop', serverAt: 10_200, session: 's' }
      ];
      clockMs = 10_500;
      await hrWatcher.run();
      expect(hrCompares).toBe(0);
      clockMs = 13_000;
      const hrMissed = await hrWatcher.run();
      expect(hrMissed.classification?.summaryLine).toBe(BLINK_TEXT.editedPageDidNotUpdate('src/PrimaryCard.tsx'));
      expect(hrCompares).toBe(1);

      // Turn 2 arrives with newer records -> clears unupdatedTurnThrough AND hotReloadDeadline = null, so Turn 2 waits 2000ms
      hrRecords = [
        ...hrRecords,
        { phase: 'pre', file: 'src/PrimaryCard.tsx', serverAt: 20_000, toolUseId: 'h2', session: 's' },
        { phase: 'post', file: 'src/PrimaryCard.tsx', serverAt: 20_100, toolUseId: 'h2', session: 's' },
        { phase: 'stop', serverAt: 20_200, session: 's' }
      ];
      clockMs = 20_500;
      await hrWatcher.run();
      expect(hrCompares).toBe(1);
      hrWatcher.stop();
    } finally {
      (globalThis as { PerformanceObserver?: unknown }).PerformanceObserver = prevPO;
    }
  });

  describe('Hand re-test fixes (9 Dec)', () => {
    it('re-test R-2: buildBlinkSummaryPayload keeps all 25 edited files in summary.files while capping findings at 20', () => {
      const result: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: null,
        changesNotChecked: false,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: Array.from({ length: 5 }, (_, i) => ({
          kind: 'rule' as const,
          name: `SideComp${i}`,
          selector: `#se-${i}`,
          sourceFile: `src/SideComp${i}.tsx`,
          editedFile: `src/styles/se-${i}.css`,
          reason: `This is in src/SideComp${i}.tsx, which your agent didn't edit.`,
          descendantCount: 0,
          structuralKey: `k-se-${i}`
        })),
        askedFor: Array.from({ length: 18 }, (_, i) => [
          {
            name: `AskedComp${i} A`,
            selector: `#af-${i}-a`,
            sourceFile: `src/AskedComp${i}.tsx`,
            editedFile: `src/styles/af-${i}.css`,
            structuralKey: `k-af-${i}-a`
          },
          {
            name: `AskedComp${i} B`,
            selector: `#af-${i}-b`,
            sourceFile: `src/AskedComp${i}.tsx`,
            editedFile: `src/styles/af-${i}.css`,
            structuralKey: `k-af-${i}-b`
          }
        ]).flat(),
        movedAlong: [],
        externalNotChecked: [
          {
            file: 'src/styles/ext-0.css',
            count: 2,
            message: '2 changes not checked. src/styles/ext-0.css was changed outside your agent.',
            items: [
              { name: 'Ext0 A', selector: '#ext-0-a', structuralKey: 'k-ext-0-a', externalFile: 'src/styles/ext-0.css' },
              { name: 'Ext0 B', selector: '#ext-0-b', structuralKey: 'k-ext-0-b', externalFile: 'src/styles/ext-0.css' }
            ]
          }
        ],
        unattributedNotChecked: [
          {
            name: 'Untraced0',
            selector: '#un-0',
            structuralKey: 'k-un-0',
            untracedFile: 'src/styles/untraced-0.css',
            reason: "Luci can't check this style change from src/styles/untraced-0.css yet."
          }
        ]
      };

      const summary = buildBlinkSummaryPayload(result, 'http://localhost:5173/');

      expect(summary.findings).toHaveLength(20);
      // 20 distinct files represented in the 20 finding slots (instead of duplicates filling slots)
      const findingFiles = new Set(summary.findings.map(f => f.editedFile).filter(Boolean));
      expect(findingFiles.size).toBe(20);

      // All 25 edited files (5 side-effect + 18 asked-for + 1 external + 1 untraced) stay in summary.files
      expect(summary.files).toHaveLength(25);
      expect(summary.files!.find(f => f.file === 'src/styles/se-0.css')).toEqual({
        file: 'src/styles/se-0.css',
        askedFor: 0,
        movedAlong: 0,
        sideEffects: 1,
        notChecked: 0
      });
      expect(summary.files!.find(f => f.file === 'src/styles/af-17.css')).toEqual({
        file: 'src/styles/af-17.css',
        askedFor: 2,
        movedAlong: 0,
        sideEffects: 0,
        notChecked: 0
      });
      expect(summary.files!.find(f => f.file === 'src/styles/ext-0.css')).toEqual({
        file: 'src/styles/ext-0.css',
        askedFor: 0,
        movedAlong: 0,
        sideEffects: 0,
        notChecked: 2
      });
      expect(summary.files!.find(f => f.file === 'src/styles/untraced-0.css')).toEqual({
        file: 'src/styles/untraced-0.css',
        askedFor: 0,
        movedAlong: 0,
        sideEffects: 0,
        notChecked: 1
      });
    });

    it('re-test R-7: buildBlinkSummaryPayload keeps every not-checked and Asked for finding before Moved along, and says how many it left out', () => {
      const result: BlinkClassificationResult = {
        status: 'not-checked',
        summaryLine: null,
        changesNotChecked: true,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: [],
        askedFor: Array.from({ length: 4 }, (_, i) => ({
          name: `Title ${i}`,
          selector: `#af-${i}`,
          sourceFile: 'src/components/Card.tsx',
          editedFile: 'src/components/Card.css',
          structuralKey: `k-af-${i}`
        })),
        movedAlong: Array.from({ length: 26 }, (_, i) => ({
          name: `Row ${i}`,
          selector: `#ma-${i}`,
          reason: 'Moved because Card changed (down).',
          causeName: 'Card',
          structuralKey: `k-ma-${i}`
        })),
        externalNotChecked: [],
        unattributedNotChecked: Array.from({ length: 4 }, (_, i) => ({
          name: 'Card',
          selector: `#card-${i}`,
          structuralKey: `k-card-${i}`,
          untracedFile: 'src/components/Card.css',
          reason: BLINK_TEXT.untracedStyleChangeReason('src/components/Card.css')
        }))
      };

      const summary = buildBlinkSummaryPayload(result, 'http://localhost:5173/');

      expect(summary.findings).toHaveLength(20);
      expect(summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector)).toEqual(['#card-0', '#card-1', '#card-2', '#card-3']);
      expect(summary.findings.filter(f => f.bucket === 'asked-for').map(f => f.selector)).toEqual(['#af-0', '#af-1', '#af-2', '#af-3']);
      expect(summary.findings.filter(f => f.bucket === 'moved-along')).toHaveLength(12);
      // counts stay the true totals
      expect(summary.counts).toEqual({ askedFor: 4, movedAlong: 26, sideEffects: 0, notChecked: 4 });
      expect(summary.leftOut).toEqual({ notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 14 });
      expect(blinkSummarySchema.safeParse(summary).success).toBe(true);
      // re-test R-7b: findings are written in the order they are kept (the edited file's finding, then not checked,
      // Side effects, Asked for, Moved along), and leftOut survives the schema
      expect(summary.findings.map(f => f.selector)).toEqual([
        '#card-0', '#card-1', '#card-2', '#card-3',
        '#af-0', '#af-1', '#af-2', '#af-3',
        ...Array.from({ length: 12 }, (_, i) => `#ma-${i}`)
      ]);
      expect(blinkSummarySchema.parse(summary).leftOut).toEqual({ notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 14 });
    });

    it('re-test R-7b: blink.json findings start with one finding per edited file, then not checked, Side effects, Asked for and Moved along', () => {
      const result: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: null,
        changesNotChecked: true,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: Array.from({ length: 3 }, (_, i) => ({
          kind: 'rule' as const,
          name: `Badge ${i}`,
          selector: `#se-${i}`,
          sourceFile: 'src/components/Badge.tsx',
          editedFile: 'src/components/Card.css',
          reason: 'This changed because Badge is used in other places too.',
          descendantCount: 0,
          structuralKey: `k-se-${i}`
        })),
        askedFor: [
          ...Array.from({ length: 3 }, (_, i) => ({
            name: `Title ${i}`,
            selector: `#af-card-${i}`,
            sourceFile: 'src/components/Card.tsx',
            editedFile: 'src/components/Card.css',
            structuralKey: `k-af-card-${i}`
          })),
          ...Array.from({ length: 2 }, (_, i) => ({
            name: 'Button',
            selector: `#af-btn-${i}`,
            sourceFile: 'src/components/Button.tsx',
            editedFile: 'src/components/Button.css',
            structuralKey: `k-af-btn-${i}`
          }))
        ],
        movedAlong: Array.from({ length: 20 }, (_, i) => ({
          name: `Row ${i}`,
          selector: `#ma-${i}`,
          reason: 'Moved because Card changed (down).',
          causeName: 'Card',
          structuralKey: `k-ma-${i}`
        })),
        externalNotChecked: [],
        unattributedNotChecked: Array.from({ length: 2 }, (_, i) => ({
          name: 'Card',
          selector: `#nc-${i}`,
          structuralKey: `k-nc-${i}`,
          untracedFile: 'src/components/Card.css',
          reason: BLINK_TEXT.untracedStyleChangeReason('src/components/Card.css')
        }))
      };

      const summary = buildBlinkSummaryPayload(result, 'http://localhost:5173/');

      // Button.css is represented first (R-2) right after Card.css, then the rest by bucket, Moved along in the slots left over
      expect(summary.findings.map(f => f.selector)).toEqual([
        '#nc-0', '#af-btn-0',
        '#nc-1',
        '#se-0', '#se-1', '#se-2',
        '#af-card-0', '#af-card-1', '#af-card-2', '#af-btn-1',
        ...Array.from({ length: 10 }, (_, i) => `#ma-${i}`)
      ]);
      expect(summary.counts).toEqual({ askedFor: 5, movedAlong: 20, sideEffects: 3, notChecked: 2 });
      expect(blinkSummarySchema.parse(summary).leftOut).toEqual({ notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 10 });

      // Not capped: the same order, and no leftOut
      const small = buildBlinkSummaryPayload({ ...result, movedAlong: result.movedAlong.slice(0, 2) }, 'http://localhost:5173/');
      expect(small.findings.map(f => f.selector)).toEqual([
        '#nc-0', '#af-btn-0', '#nc-1', '#se-0', '#se-1', '#se-2', '#af-card-0', '#af-card-1', '#af-card-2', '#af-btn-1', '#ma-0', '#ma-1'
      ]);
      expect(small.leftOut).toBeUndefined();
    });
  });
});
