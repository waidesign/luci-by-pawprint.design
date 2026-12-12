/// <reference lib="dom" />
/**
 * One page with the real On spec UI (mountOnSpec) and every card state, Changes section and Figma chip in
 * it, for the checks that compare looks across the list cards, the pin popover, the Changes tab and the
 * Figma tab. The data is made up; the callbacks do nothing but move the UI along.
 */
import type { Browser, Page } from 'playwright';
import { BLINK_TEXT, type BlinkClassificationResult, type RuleMeta, type SpecComponent } from '@luci-dev/format/capture';
import { FIGMA_ERROR_CODES, type FigmaDiffItem, type FigmaLayerStatus, type FigmaQuestion } from '@luci-dev/format/figma';
import { CONTRAST_SCRIPT } from './themeContrast.js';

const AT = '2026-12-11T04:00:00.000Z';
const LONG_FILE = 'src/components/membership/plans/StudioMembershipPlanSelectionCard.css';

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Gallery</title><style>
  body { margin: 0; font-family: sans-serif; background: #ffffff; }
  main { margin-left: 620px; padding: 24px; display: grid; grid-template-columns: repeat(3, 200px); gap: 32px; }
  main > * { padding: 12px; background: #e5e7eb; }
</style></head><body><main>
  <button id="g-on" type="button">Buy now</button>
  <button id="g-drift" type="button">Book a bench</button>
  <p id="g-norule">Intro text</p>
  <nav id="g-excused">Site nav</nav>
  <div id="g-figma">Figma button</div>
  <div id="g-ambiguous">Plan</div>
  <article id="g-card-1" data-variant="featured"><h3>Clay bench</h3></article>
  <article id="g-card-2" data-variant="featured"><h3>Print press</h3></article>
  <button id="g-btn-1" type="button" data-variant="primary">Save</button>
  <button id="g-btn-2" type="button" data-variant="primary">Reserve</button>
  <p id="g-moved">Helper caption</p>
  <p id="g-untraced">Untraced</p>
</main></body></html>`;

const component = (id: string, name: string, state: SpecComponent['state'], more: Partial<SpecComponent> = {}): SpecComponent => ({
  id, name, selector: `#${id}`, page: '/', state,
  ruleFile: state === 'no-rule' ? null : `.luci/design/example-com.component.${id}.design.md`,
  checkedAt: AT, widthsChecked: [375, 1440], matches: 3, fixRounds: 0, needsHuman: false,
  differences: state === 'drift'
    ? [{ kind: 'style', part: 'container', property: 'padding', expected: '24px', actual: '12px', comment: 'padding 12px, rule says 24px', priority: 'medium' }]
    : [],
  ...more
});

const COMPONENTS: SpecComponent[] = [
  component('g-on', 'Primary button', 'on-spec'),
  component('g-drift', 'Book button', 'drift'),
  component('g-norule', 'Intro text', 'no-rule'),
  component('g-excused', 'Site nav', 'excused', { excuse: { reason: 'Kept for launch', role: 'Designer', at: AT } as SpecComponent['excuse'] }),
  component('g-figma', 'Figma button', 'drift'),
  component('g-ambiguous', 'Plan', 'no-rule', { reason: 'ambiguous-rule' })
];

const meta = (origin: RuleMeta['origin'], originDetail: string): RuleMeta => ({
  origin, originDetail, confirmedByRole: 'Designer', confirmedAt: AT, history: [{ kind: 'created', role: 'Designer', at: AT }]
} as RuleMeta);

const RULES_META: Record<string, RuleMeta> = {
  'example-com.component.g-on.design.md': meta('capture', 'https://example.com'),
  'example-com.component.g-drift.design.md': meta('capture', 'https://example.com'),
  'example-com.component.g-figma.design.md': meta('figma', 'https://www.figma.com/design/SampleFileKey12345678901?node-id=10-10')
};

const override = { part: 'container', property: 'padding', figmaValue: '24px', localValue: '12px', reason: 'Tighter on this page', role: 'Designer' as const, at: AT };
const figmaRule = (n: number, label: string, status: FigmaLayerStatus, more: Record<string, unknown> = {}) => ({
  ruleFile: `.luci/design/figma.component.layer-${n}.design.md`, layerKey: `layer-${n}`, label, fileKey: 'SampleFileKey12345678901', nodeId: `10:${n}`, status, overrides: [], ...more
});
const diffItem = (id: string, group: FigmaDiffItem['group'], title: string, more: Partial<FigmaDiffItem> = {}): FigmaDiffItem => ({
  id, group, title, detail: 'padding 24px -> 32px. 1 component affected', targetKey: id, decision: 'pending', ...more
});

const QUESTION: FigmaQuestion = {
  id: 'q1', kind: 'layer-match' as FigmaQuestion['kind'], fileKey: 'SampleFileKey12345678901', frameNodeId: '10:1', targetId: 'layer-3',
  prompt: 'Which component is "Hero banner"?', options: [{ id: 'skip', label: 'Not built yet' }], allowPointOnPage: true, createdAt: AT
};

const figmaData = (withQuestion: boolean) => ({
  status: {
    filesCount: 1, framesCount: 1, layersCount: 4, tokensCount: 2, questionsCount: withQuestion ? 1 : 0, pendingDiffCount: 2, overridesCount: 1, orphanedCount: 1, waitingCount: 1,
    matchedRules: [
      figmaRule(1, 'Figma layer', 'matched', { ruleFile: '.luci/design/example-com.component.g-figma.design.md', how: 'name', component: 'FigmaButton', selector: '#g-figma', overrides: [override] }),
      figmaRule(2, 'Old footer', 'orphaned'),
      figmaRule(3, 'Hero banner', 'unmatched'),
      figmaRule(4, 'Price table', 'waiting-for-build')
    ]
  },
  questions: withQuestion ? [QUESTION] : [],
  pendingDiff: {
    version: 1, fileKey: 'SampleFileKey12345678901', frameNodeId: '10:1', importedAt: AT,
    items: [
      diffItem('d-change', 'components-changed', 'Figma layer'),
      diffItem('d-done', 'components-changed', 'Price table', { decision: 'accepted' }),
      diffItem('d-match', 'needs-match', 'Needs a match: Old footer', { suggestions: [{ id: 's1', label: 'Footer', value: 'Footer' }] })
    ]
  },
  layerSizes: {}
});

const change = (n: string) => ({ selector: `#g-${n}`, structuralKey: `k-${n}` });
const CLASSIFICATION: BlinkClassificationResult = {
  status: 'side-effects', summaryLine: null, changesNotChecked: true, partlyChecked: false, canShowCleanLine: false,
  sideEffects: ['card-1', 'card-2'].map(n => ({ ...change(n), kind: 'rule' as const, name: 'Card', component: 'Card', reason: BLINK_TEXT.sharedComponentM1('Card'), descendantCount: 0 })),
  askedFor: ['btn-1', 'btn-2'].map(n => ({ ...change(n), name: 'Button' })),
  movedAlong: [{ ...change('moved'), name: 'Helper caption', reason: BLINK_TEXT.movedReason('Button', '8px down'), causeName: 'Button' }],
  externalNotChecked: [],
  unattributedNotChecked: [{ ...change('untraced'), name: 'Untraced', untracedFile: LONG_FILE }],
  itemMetaByKey: Object.fromEntries([
    ...['card-1', 'card-2'].map(n => [`k-${n}`, { component: 'Card', componentRoot: true, changeSummary: 'border-top-width 1px → 2px, border-right-width 1px → 2px, background-color rgb(255, 255, 255) → rgb(219, 234, 254)' }]),
    ...['btn-1', 'btn-2'].map(n => [`k-${n}`, { component: 'Button', componentRoot: true, changeSummary: 'padding 8px 14px → 10px 18px' }])
  ])
};

/** Open the gallery page with the On spec UI mounted. `question` adds a waiting Figma question (it hides Change match on cards). */
export async function openOnSpecGallery(browser: Pick<Browser, 'newContext'>, bundle: string, options: { question?: boolean } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  await page.route('http://gallery.test/**', route => route.fulfill({ contentType: 'text/html', body: HTML }));
  await page.goto('http://gallery.test/');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(CONTRAST_SCRIPT);
  await page.evaluate(({ components, rulesMeta, figma, classification, swapCode }) => {
    const w = window as any;
    const noop = async () => {};
    w.__handle = w.LuciCapture.mountOnSpec({
      initial: {
        state: { version: 1, taskKey: 'gallery', updatedAt: '2026-12-11T04:00:00.000Z', widths: [375, 1440], components },
        rulesMeta, report: '', settings: { blockDone: true, hoverBadge: false }, profile: { role: 'Designer', saved: true }, figma,
        blink: { enabled: true, supported: true, editTrackingActive: true, classification }
      },
      callbacks: {
        onExcuse: noop, onUpdateRule: noop, onSendBack: noop, onMarkReviewed: noop, onSaveRole: noop, onRemoveRule: noop, onKeepChanges: noop,
        onAddRule: async () => ({ ruleFile: '.luci/design/app.component.intro-text.design.md' }),
        onCheckNow: () => (w.__failCheck ? Promise.reject(new Error('Check failed')) : Promise.resolve()),
        onOverrideFigmaRule: noop, onAnswerFigmaQuestion: noop, onChangeFigmaMatch: noop, onStartFigmaPicker: () => {}, onCancelFigmaPicker: () => {},
        onDecideFigmaDiff: async (input: { action: string; confirmSwap?: boolean }) => {
          if (input.action === 'rematch' && !input.confirmSwap) throw Object.assign(new Error('Footer is matched to another layer. Swap them?'), { code: swapCode });
        }
      }
    });
  }, { components: COMPONENTS, rulesMeta: RULES_META, figma: figmaData(options.question ?? false), classification: CLASSIFICATION, swapCode: FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED } as any);
  await page.locator('[data-part="on-spec-pill"]').waitFor();
  return page;
}

/** Light, dark, and system with the OS in dark (the media query path). */
export const GALLERY_THEMES = ['light', 'dark', 'system'] as const;

/** Put the On spec UI in one of GALLERY_THEMES and let colour transitions finish. */
export async function setGalleryTheme(page: Page, theme: (typeof GALLERY_THEMES)[number]): Promise<void> {
  await page.emulateMedia({ colorScheme: theme === 'light' ? 'light' : 'dark' });
  await page.evaluate(t => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('.luci-theme')!.setAttribute('data-theme', t), theme);
  await page.waitForTimeout(300);
}

export type GalleryTab ='on-spec' | 'changes' | 'figma';

/** The panel open on one tab (a pin popover closes first). */
export async function openGalleryTab(page: Page, tab: GalleryTab): Promise<void> {
  if ((await page.locator('[data-part="on-spec-panel"]').count()) === 0) await page.locator('[data-part="on-spec-pill"]').click();
  await page.locator(`[data-tab="${tab}"]`).click();
}

/** The pin popover of one component (the panel closes). */
export async function openGalleryPopover(page: Page, id: string): Promise<void> {
  const open = page.locator('[data-part="on-spec-popover"]');
  if ((await open.count()) > 0) {
    if ((await open.getAttribute('data-component-id')) === id) return;
    await open.locator('[data-action="close-popover"]').click();
  }
  await page.locator(`[data-part="on-spec-pin"][data-component-id="${id}"]`).click();
  await page.locator(`[data-part="on-spec-popover"][data-component-id="${id}"]`).waitFor();
}

export const galleryRow = (id: string): string => `[data-part="on-spec-row"][data-component-id="${id}"]`;
export const GALLERY_POPOVER = '[data-part="on-spec-popover"]';

/** The boxes that open inside a card: what to click on which card, and the box that shows. */
export const GALLERY_BOXES: ReadonlyArray<{ id: string; action: string; box: string }> = [
  { id: 'g-drift', action: 'excuse-open', box: 'excuse-box' },
  { id: 'g-drift', action: 'update-rule-open', box: 'update-rule-confirm-box' },
  { id: 'g-drift', action: 'send-back-open', box: 'send-back-box' },
  { id: 'g-drift', action: 'remove-rule-open', box: 'remove-rule-confirm-box' },
  { id: 'g-figma', action: 'update-rule-open', box: 'figma-update-dialog' },
  { id: 'g-ambiguous', action: 'change-figma-match', box: 'choose-figma-rule-box' },
  { id: 'g-norule', action: 'add-rule', box: 'rule-added-undo' },
  { id: 'g-on', action: 'why-rule', box: 'why-rule-card' }
];

/** What one element looks like: its shape, its text, the colour behind it and what its colours must be. */
export interface GalleryLook {
  what: string;
  text: string;
  height: number;
  padding: string;
  radius: string;
  gap: string;
  font: string;
  fill: string;
  behind: string;
  color: string;
  ratio: number;
  icon: { color: string; ratio: number; gap: number } | null;
  insideCard: boolean;
  tokens: Record<string, string>;
}

/** Read every element `selector` finds inside `scope` (both in the On spec shadow root). */
export async function readGallery(page: Page, scope: string, selector: string): Promise<GalleryLook[]> {
  return page.evaluate(({ scope: s, selector: q }) => {
    const lc = (window as any).__lc;
    const root = document.querySelector('luci-on-spec')!.shadowRoot!;
    const host = root.querySelector(s);
    if (!host) return [];
    const els = Array.from(host.querySelectorAll(q)) as HTMLElement[];
    return els.map(el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const svg = el.querySelector(':scope > svg, :scope > span > svg');
      const word = svg ? (el.querySelector(':scope > span:last-child') as HTMLElement) : el;
      const tokens: Record<string, string> = {};
      const parent = el.parentElement!;
      for (const t of ['ink', 'ink-secondary', 'link', 'surface-sunken', 'primary-soft', 'warning-bg', 'accent', 'on-accent', 'success-100', 'success-700', 'warning-100', 'warning-700', 'muzzle-900']) {
        const p = document.createElement('span');
        p.style.color = `var(--luci-color-${t})`;
        parent.appendChild(p);
        tokens[t] = getComputedStyle(p).color;
        p.remove();
      }
      const card = el.closest('.os-row, .os-popover, .os-panel')!.getBoundingClientRect();
      return {
        what: `${el.getAttribute('data-part') ?? el.className} ${el.getAttribute('data-state') ?? el.getAttribute('data-kind') ?? ''}`.trim(),
        text: (word.textContent ?? '').trim(),
        height: r.height,
        padding: cs.padding,
        radius: cs.borderTopLeftRadius,
        gap: cs.columnGap,
        font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`,
        fill: cs.backgroundColor,
        behind: lc.fill(parent),
        color: getComputedStyle(word).color,
        ratio: lc.contrast(word),
        icon: svg ? { color: getComputedStyle(svg).color, ratio: lc.contrast(svg), gap: Math.round(word.getBoundingClientRect().left - svg.getBoundingClientRect().right) } : null,
        insideCard: r.right <= card.right + 0.5 && r.left >= card.left - 0.5,
        tokens
      };
    });
  }, { scope, selector });
}

/** What every kit badge must be: 22 high, 0 8 padding, micro text, pill, seen on what is behind it, readable. */
export function badgeProblems(where: string, b: GalleryLook): string[] {
  const at = `${where} ${b.what} "${b.text}"`;
  const out: string[] = [];
  if (Math.abs(b.height - 22) > 0.1) out.push(`${at}: ${b.height} high, expected 22`);
  if (b.padding !== '0px 8px') out.push(`${at}: padding ${b.padding}, expected 0px 8px`);
  if (b.font !== '12px/20px 600') out.push(`${at}: text ${b.font}, expected micro 12px/20px 600`);
  if (b.fill === b.behind) out.push(`${at}: fill ${b.fill} is the colour behind it`);
  if (b.ratio < 4.5) out.push(`${at}: text ${b.ratio}:1 (needs 4.5:1)`);
  if (b.icon && b.icon.ratio < 3) out.push(`${at}: icon ${b.icon.ratio}:1 (needs 3:1)`);
  if (b.icon && b.icon.gap !== 4) out.push(`${at}: ${b.icon.gap} between the icon and the word, expected 4`);
  if (!b.insideCard) out.push(`${at}: passes the edge of its card`);
  return out;
}

/** What every box in a card must be: the kit confirm card (radius-md, 12 padding, 8 gap, no border), seen on what is behind it. */
export function boxProblems(where: string, b: GalleryLook): string[] {
  const at = `${where} ${b.what}`;
  const out: string[] = [];
  if (b.padding !== '12px') out.push(`${at}: padding ${b.padding}, expected 12px`);
  if (b.radius !== '12px') out.push(`${at}: radius ${b.radius}, expected radius-md 12px`);
  if (b.gap !== '8px') out.push(`${at}: gap ${b.gap}, expected 8px`);
  if (b.fill === b.behind) out.push(`${at}: fill ${b.fill} is the colour behind it`);
  if (!b.insideCard) out.push(`${at}: passes the edge of its card`);
  return out;
}
