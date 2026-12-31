/**
 * Blink rolling baseline watcher (v0.9, Milestone 1, Plan §3.1 B–E & §3.6 step 5).
 *
 * - Captures settled DOM/CSS baselines (parent-relative rects, declared CSS cascade + `--*`
 *   custom properties, stylesheet rule provenance, non-default visual styles, markup, own text,
 *   and class-free structural identity keys) in <= 40 ms chunks measured via `performance.mark`.
 * - Persists compact pooled baselines (<= 512 KB) in `sessionStorage` with reload fallback.
 * - Guards against transient settle/non-edit noise (fonts, eager images, short CSS transitions,
 *   2-frame rAF stability, script `style` animations during settle, CSS animations, 600ms input
 *   guard, scroll, and >= 2px viewport resize).
 * - Freezes the baseline while the agent's edit records show an open turn, and compares once when it
 *   ends. Page activity with no record and no file change on disk only refreshes the baseline.
 * - Coordinates with `luci serve` via GET /blink/context, GET /blink/records, POST /blink/context,
 *   and POST /blink/summary.
 */
import {
  BLINK_DECLARED_PROPS,
  BLINK_DISK_HOLD_MS,
  BLINK_REDRAW_WAIT_MS,
  BLINK_EXCLUDED_PROPS,
  BLINK_GUARD_MARGIN_MS,
  BLINK_HOT_RELOAD_WAIT_MS,
  BLINK_RECORDS_POLL_MS,
  BLINK_TEXT,
  BLINK_TURN_GAP_FALLBACK_MS,
  BLINK_TRACED_PROPS,
  BLINK_VISUAL_PROPS,
  blinkContextToClassifyFields,
  buildElementIdentityKey,
  changedInlineStyleProps,
  classifyBlinkCollateral,
  classifyBlinkCollateralChunked,
  compactBlinkStyleValue,
  compareStyleMaps,
  hashElementContent,
  isFlowAlignmentProperty,
  isNothingStyleValue,
  isBlinkShellRecord,
  isSameBlinkSession,
  isTextFileEdit,
  matchBaselineElements,
  matchBaselineElementsChunked,
  normalizeFlowAlignment,
  normalizeProjectPath,
  type BlinkAnnotationInput,
  type BlinkChunkOptions,
  type BlinkClassificationResult,
  type BlinkClassifyInput,
  type BlinkContextGetResponse,
  type BlinkContextPostRequest,
  type BlinkContextPostResponse,
  type BlinkCoverageReason,
  type BlinkDeclaredProperty,
  type BlinkEditRecord,
  type BlinkElementState,
  type BlinkRecordsResponse,
  type BlinkRuleMatch,
  type BlinkSummary,
  type BlinkSummaryFile,
  type BlinkSummaryFinding
} from '@luci-dev/format/capture';
import { routeOf } from '@luci-dev/format/feedback';
import {
  collectUntracedProperties,
  declaredCustomProperties,
  matchRulesChunked,
  resolveAuthoredValue,
  type CascadeMatch,
  type CascadeState
} from '../cascade.js';
import {
  hasRules,
  isMediaRule,
  isShadowRoot,
  isStyleRule,
  isSupportsRule,
  mediaMatches
} from '../realm.js';
import { LUCI_UI_ATTRIBUTE, querySelectorDeep } from '../dom.js';
import { LUCI_FRAME_NAME } from '../responsive.js';
import { findOpenTurnBaselineAt, readBlinkTurn, type BlinkTurn } from './blinkEditGroup.js';
import { BLINK_PEEK_ATTR, type StyleChange } from './blinkPeek.js';
import { openOtherTabs } from './otherTabs.js';

export const BLINK_ELEMENT_CAP = 5000;
export const BLINK_ROLLING_BASELINE_KEY = 'luci.blink.rollingBaseline';
export const BLINK_TAB_BASELINES_KEY = 'luci.blink.tabBaselines';
export const BLINK_TAB_CHANNEL_NAME = 'luci.blink.tabs';
export const BLINK_STORAGE_MAX_BYTES = 512 * 1024;
/** The last saved result lives under the baseline's key plus this suffix. */
export const BLINK_LAST_RESULT_KEY_SUFFIX = '.lastResult';
/** Size limit (characters) for the saved last result; over it the style peeks go first, then the result. */
export const BLINK_LAST_RESULT_MAX_CHARS = 128 * 1024;
export const BLINK_MAX_CHUNK_MS = 40;
export const BLINK_DEFAULT_CHUNK_MS = 30;
export const BLINK_VIEWPORT_RESET_PX = 2;
export const BLINK_SETTLE_DEBOUNCE_MS = 250;
export const BLINK_STYLESHEET_FOLLOWUP_MS = 800;
export const BLINK_FONTS_CAP_MS = 400;
export const BLINK_IMG_CAP_MS = 1200;
export const BLINK_TRANSITION_CAP_MS = 600;
export const BLINK_RAF_CAP_MS = 1800;
export const BLINK_INPUT_GUARD_MS = 600;
/**
 * To tell a timer animation from an edit, a compare watches a would-be Side effect's inline style: an
 * animation changes it this many more times, never this long apart. An edit's own few steps end sooner.
 */
export const BLINK_STYLE_REPEATS = 3;
export const BLINK_STYLE_REPEAT_CAP_MS = 600;
export const BLINK_TAB_HEARTBEAT_MS = 10_000;
export const BLINK_TAB_STALE_MS = 5 * 60 * 1000;

export { BLINK_DECLARED_PROPS, BLINK_EXCLUDED_PROPS, BLINK_TRACED_PROPS, BLINK_VISUAL_PROPS };
const UNTRACED_ELEMENT_SKIP_PROPS: ReadonlySet<string> = new Set([...BLINK_TRACED_PROPS, ...BLINK_EXCLUDED_PROPS]);
const UNTRACED_PSEUDO_SKIP_PROPS: ReadonlySet<string> = new Set(BLINK_EXCLUDED_PROPS);
const MARKER_HOST_TAGS: ReadonlySet<string> = new Set(['LI', 'SUMMARY']);

const PEEK_EXTRA_PROPS = [
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'width',
  'height',
  'transform',
  'top',
  'right',
  'bottom',
  'left'
] as const;

const SKIP_ELEMENT_TAGS = new Set([
  'html',
  'head',
  'body',
  'script',
  'style',
  'link',
  'meta',
  'title',
  'template',
  'noscript',
  'base',
  'slot'
]);

const INLINE_FORMATTING_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'br',
  'wbr',
  'small',
  'sup',
  'sub'
]);

const SVG_INTERNAL_TAGS = new Set([
  'path',
  'circle',
  'rect',
  'line',
  'polygon',
  'polyline',
  'g',
  'ellipse',
  'defs',
  'use',
  'tspan',
  'text'
]);

const LANDMARK_NAMES: Readonly<Record<string, string>> = {
  header: 'Header',
  footer: 'Footer',
  nav: 'Navigation',
  main: 'Main',
  aside: 'Sidebar'
};

export interface BlinkFrameworkDetails {
  components?: string[];
  componentFiles?: string[];
  source?: { file: string; line?: number; column?: number };
  pageSource?: string;
  reactKey?: string | null;
}

export interface BlinkAnnotationContext {
  annotatedSelectors: string[];
  annotatedName: string;
}

export interface BlinkBridgeClient {
  getBlinkContext: () => Promise<BlinkContextGetResponse>;
  getBlinkRecords: () => Promise<BlinkRecordsResponse>;
  postBlinkContext: (req: BlinkContextPostRequest) => Promise<BlinkContextPostResponse>;
  postBlinkSummary: (summary: BlinkSummary) => Promise<unknown>;
}

export interface BlinkStoredBaseline {
  version: 1;
  route: string;
  serverBaselineAt: number;
  allReadable: boolean;
  viewport: { width: number; height: number };
  coverage?: { checked: number; total: number; reason: BlinkCoverageReason };
  lostInTurn?: boolean;
  sheetRules: Record<string, string[]>;
  elements: BlinkElementState[];
  peekExtra?: Record<string, Record<string, string>>;
}

export interface BlinkPerfMetrics {
  totalMs: number;
  maxChunkMs: number;
  chunkCount: number;
}

export interface BlinkWatcherState {
  classification: BlinkClassificationResult | null;
  summary: BlinkSummary | null;
  peekStylesByKey: Record<string, Record<string, StyleChange>>;
  eligibleCount: number;
  cap: number;
  storageBytes: number;
  serverBaselineAt: number | null;
  editTrackingActive: boolean;
  supported: boolean;
  disconnected: boolean;
  /** The result is from the 2-minute preview: the agent's turn hasn't ended yet. */
  preview?: boolean;
  metrics?: BlinkPerfMetrics;
}

/** What `sessionStorage` keeps of the result that was showing, for a reload or a toolbar restart. */
interface SavedBlinkResult {
  v: 1;
  route: string;
  pageUrl: string;
  viewport?: { width: number; height: number };
  classification: BlinkClassificationResult;
  summary: BlinkSummary;
  peekStylesByKey: Record<string, Record<string, StyleChange>>;
  preview?: boolean;
}

export interface BlinkWatcherOptions {
  doc?: Document;
  bridge: BlinkBridgeClient;
  /** Project root path from `/health` so absolute `data-vite-dev-id` paths map cleanly. */
  projectDir?: string;
  /** Framework resolver (typically `frameworkDetails` from `@luci-dev/feedback`). */
  getFrameworkDetails?: (el: Element) => Promise<BlinkFrameworkDetails>;
  /** Current open annotations on this route. */
  getAnnotations?: () => Promise<BlinkAnnotationContext | null> | BlinkAnnotationContext | null;
  onUpdate: (state: BlinkWatcherState) => void;
  /** The pushed back side effects that the last read showed undone. */
  getUndoneChanges?: () => NonNullable<BlinkClassifyInput['undoneChanges']>;
  /**
   * Every time the page was read: its elements as they are now. `lastEditOfClosedTurn` gives the time of the agent's
   * last edit or command (0 without one), or null while a turn is open: then what the page shows can still change back.
   */
  onRead?: (page: { route: string; width: number; elements: readonly BlinkElementState[] }, lastEditOfClosedTurn: () => Promise<number | null>) => void;
  /** A check of the agent's changes started (after its turn, or as a preview while it still works) or ended. */
  onChecking?: (check: 'turn' | 'preview' | null) => void;
  elementCap?: number;
  chunkMs?: number;
  debounceMs?: number;
  stylesheetFollowupMs?: number;
  fontsCapMs?: number;
  imgCapMs?: number;
  transitionCapMs?: number;
  rafCapMs?: number;
  inputGuardMs?: number;
  /** How often a visible tab asks for new edit records. */
  recordPollMs?: number;
  /** How long a file change with no edit record waits for one. */
  diskHoldMs?: number;
  /** How long a finished turn waits for the page to change before it is compared. */
  hotReloadWaitMs?: number;
  storageKey?: string;
  /** Debug log: gets one line, with the reason, whenever the panel resets or a saved result is used. */
  log?: (message: string) => void;
  /** Size limit for the saved last result; the default is `BLINK_LAST_RESULT_MAX_CHARS`. */
  lastResultMaxChars?: number;
  now?: () => number;
  /** Override settle wait in unit tests if needed. */
  skipSettleWait?: boolean;
}

export interface BlinkWatcherHandle {
  run(options?: { force?: boolean }): Promise<BlinkWatcherState>;
  keepChanges(): Promise<BlinkWatcherState>;
  getState(): BlinkWatcherState;
  setAnnotations(ann: BlinkAnnotationContext | null): void;
  syncAnnotations(): Promise<void>;
  stop(): void;
}

const nowPerf = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

const delayMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const round1 = (n: number): number => Math.round(n * 10) / 10;

function markPerf(name: string): void {
  try {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(name);
    }
  } catch {
    // ignore unsupported performance.mark
  }
}

function measurePerf(name: string, startMark: string, endMark: string): number | null {
  try {
    if (typeof performance !== 'undefined' && typeof performance.measure === 'function') {
      const m = performance.measure(name, startMark, endMark);
      return m?.duration ?? null;
    }
  } catch {
    // ignore missing marks
  }
  return null;
}

const BLINK_PHASE_MARKS = [
  'luci:blink:start',
  'luci:blink:end',
  'luci:blink:mask:start',
  'luci:blink:mask:end',
  'luci:blink:classify:start',
  'luci:blink:classify:end',
  'luci:blink:peek:start',
  'luci:blink:peek:end',
  'luci:blink:pack:start',
  'luci:blink:pack:end'
] as const;

function clearBlinkPerf(chunkCount = 0): void {
  try {
    if (typeof performance === 'undefined') return;
    if (typeof performance.clearMarks === 'function') {
      for (const name of BLINK_PHASE_MARKS) {
        performance.clearMarks(name);
      }
      for (let i = 1; i <= chunkCount; i++) {
        performance.clearMarks(`luci:blink:chunk:${i}`);
      }
    }
    if (typeof performance.clearMeasures === 'function') {
      performance.clearMeasures('luci:blink:check');
    }
  } catch {
    // ignore unsupported performance clearing
  }
}

function createBlinkChunkYielder(options: BlinkChunkOptions = {}): () => Promise<void> {
  const limitMs = Math.min(BLINK_MAX_CHUNK_MS, Math.max(1, options.chunkMs ?? BLINK_DEFAULT_CHUNK_MS));
  const yieldFn = options.yieldFn ?? (() => new Promise<void>(resolve => setTimeout(resolve, 0)));
  let chunkStart = nowPerf();
  return async () => {
    if (nowPerf() - chunkStart >= limitMs) {
      await yieldFn();
      chunkStart = nowPerf();
    }
  };
}

export function stripUrlQueryAndHash(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'http://localhost/';
  try {
    const u = new URL(trimmed);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return trimmed.replace(/[?#].*$/, '') || 'http://localhost/';
  }
}

function isLuciElement(el: Element): boolean {
  if (el.hasAttribute(LUCI_UI_ATTRIBUTE)) return true;
  if (el.closest(`[${LUCI_UI_ATTRIBUTE}]`)) return true;
  if (el.tagName.toLowerCase().startsWith('luci-')) return true;
  if (el.tagName === 'IFRAME' && (el as HTMLIFrameElement).name === LUCI_FRAME_NAME) return true;
  return false;
}

function isLuciOrPeekMutation(m: MutationRecord): boolean {
  const isOurs = (n: Node | null): boolean => {
    if (!n) return false;
    const el = n instanceof Element ? n : n.parentElement;
    if (!el) return false;
    return isLuciElement(el) || el.hasAttribute(BLINK_PEEK_ATTR) || Boolean(el.closest(`[${BLINK_PEEK_ATTR}]`));
  };
  if (isOurs(m.target)) return true;
  if (m.type === 'childList') {
    const nodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
    if (nodes.length > 0 && nodes.every(isOurs)) return true;
  }
  return false;
}


function stylesheetLinkHref(n: Node): string | null {
  if (!(n instanceof Element) || n.tagName.toUpperCase() !== 'LINK') return null;
  if (!(n.getAttribute('rel') ?? '').toLowerCase().includes('stylesheet')) return null;
  return n.getAttribute('href')?.trim() || null;
}

/** True when two hrefs name the same stylesheet file with a different query (a hot reload's new copy). */
function isNewQueryForSamePath(oldHref: string, newHref: string, base: string): boolean {
  try {
    const a = new URL(oldHref, base);
    const b = new URL(newHref, base);
    return a.origin === b.origin && a.pathname === b.pathname && a.search !== b.search;
  } catch {
    return false;
  }
}

/**
 * On unsupported stacks: a stylesheet link replaced by one with the same path and a new query,
 * either by changing its `href` or by removing it once its new copy is in the page. Inserting a
 * style or a link on its own (a menu, a lazy route) is not a hot reload.
 */
function isReplacedStylesheetLink(m: MutationRecord, doc: Document, base: string): boolean {
  if (m.type === 'attributes') {
    if (m.attributeName !== 'href' || !m.oldValue) return false;
    const href = stylesheetLinkHref(m.target);
    return href !== null && isNewQueryForSamePath(m.oldValue.trim(), href, base);
  }
  if (m.type !== 'childList') return false;
  for (const removed of Array.from(m.removedNodes)) {
    const oldHref = stylesheetLinkHref(removed);
    if (!oldHref) continue;
    for (const link of Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'))) {
      const href = stylesheetLinkHref(link);
      if (href && isNewQueryForSamePath(oldHref, href, base)) return true;
    }
  }
  return false;
}

/** True when a mutation adds or changes a `<style>` or stylesheet link (they settle more slowly). */
function touchesStylesheet(m: MutationRecord): boolean {
  const target = m.target instanceof Element ? m.target : m.target?.parentElement;
  if (target && (target.tagName?.toUpperCase() === 'STYLE' || stylesheetLinkHref(target) !== null)) return true;
  return Array.from(m.addedNodes ?? []).some(n =>
    (n as Element).tagName?.toUpperCase() === 'STYLE' || stylesheetLinkHref(n) !== null
  );
}

function findReactFiber(el: Element): Record<string, unknown> | null {
  const rec = el as unknown as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
      const f = rec[k];
      if (f && typeof f === 'object') return f as Record<string, unknown>;
    }
  }
  return null;
}

function hasAnyReactFiber(doc: Document): boolean {
  const root = doc.body;
  if (!root) return false;
  if (findReactFiber(root)) return true;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let checked = 0;
  let cur: Node | null = walker.nextNode();
  while (cur && checked < 400) {
    checked += 1;
    const el = cur as Element;
    if (!isLuciElement(el) && findReactFiber(el)) return true;
    cur = walker.nextNode();
  }
  return false;
}

/**
 * Confirm page-side React + Vite markers per plan §3.1 A (dropping `import.meta.hot`):
 * - Vite: `<script type="module" src*=".../@vite/client...">` or `<style data-vite-dev-id>`
 * - React: React fiber presence on the page
 */
export function detectPageReactViteMarkers(doc: Document): {
  hasVite: boolean;
  hasReact: boolean;
  supported: boolean;
} {
  const hasVite = Boolean(
    doc.querySelector('script[type="module"][src*="/@vite/client"], style[data-vite-dev-id]')
  );
  const hasReact = hasAnyReactFiber(doc);
  return { hasVite, hasReact, supported: hasVite && hasReact };
}

/**
 * Normalize a Vite dev ID, `/@fs/` path, or stylesheet URL into a `/` project-relative path
 * so browser rule provenance matches server `editedFiles`.
 */
export function normalizeBlinkSheetFile(
  raw: string,
  options: { origin?: string; projectDir?: string } = {}
): string {
  let s = raw.trim().replace(/[?#].*$/, '');
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (!options.origin || u.origin === options.origin || /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) {
        s = decodeURIComponent(u.pathname);
      }
    } catch {
      // keep raw
    }
  } else {
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw
    }
  }
  if (s.startsWith('/@fs/')) {
    s = s.slice(4).replace(/^\/([A-Za-z]:)/, '$1');
  }
  s = s.replace(/\\/g, '/');
  if (options.projectDir) {
    const proj = options.projectDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (proj) {
      const isWin = /^[A-Za-z]:\//.test(proj);
      const cmpS = isWin ? s.toLowerCase() : s;
      const cmpProj = isWin ? proj.toLowerCase() : proj;
      if (cmpS.startsWith(`${cmpProj}/`)) {
        s = s.slice(proj.length + 1);
      }
    }
  }
  return normalizeProjectPath(s);
}

const VITE_INTERNAL_URL_RE = /\/(?:@vite|@react-refresh|node_modules\/\.vite\/deps)\//;
/** Vite HMR timestamp query appended when a module or stylesheet is re-fetched after an edit. */
export const HMR_TIMESTAMP_QUERY_RE = /[?&]t=\d+(?=&|#|$)/;
const STYLESHEET_URL_RE = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss)(?:\?|$)/i;
/** Dev-server update requests only (webpack and Parcel); a query on an ordinary file is not one. */
const UNSUPPORTED_HOT_RELOAD_URL_RE = /(?:\.hot-update\.(?:json|js|mjs)(?:[?#]|$)|\/__(?:webpack_hmr|parcel_hmr)\b)/i;
const SOURCE_MODULE_PATH_RE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|json|vue|svelte|astro|mdx?)$/i;
/** Most loaded module paths sent with one check. */
const LOADED_MODULE_CAP = 2000;

function isSameOriginOrRelative(url: string, origin?: string): boolean {
  if (!origin || !/^https?:\/\//i.test(url)) return true;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * The path of a loaded project source file, without its query, or null. It only says which files the
 * page uses, so a change to one on disk is noticed; it never says that an edit happened.
 */
export function blinkLoadedModulePath(url: string, origin?: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || VITE_INTERNAL_URL_RE.test(trimmed) || /\/node_modules\//.test(trimmed)) return null;
  if (!isSameOriginOrRelative(trimmed, origin)) return null;
  try {
    const path = new URL(trimmed, origin || 'http://localhost/').pathname;
    return SOURCE_MODULE_PATH_RE.test(path) && path.length <= 4096 ? path : null;
  } catch {
    return null;
  }
}

export function isUnsupportedHotReloadResourceUrl(url: string, origin?: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (VITE_INTERNAL_URL_RE.test(trimmed)) return false;
  if (!isSameOriginOrRelative(trimmed, origin)) return false;
  return UNSUPPORTED_HOT_RELOAD_URL_RE.test(trimmed);
}

/** The stylesheets the page has loaded, as it names them, for `POST /blink/context`. */
export function collectLoadedStylesheets(doc: Document): string[] {
  const loaded = new Set<string>();
  for (const styleEl of Array.from(doc.querySelectorAll('style[data-vite-dev-id]'))) {
    if (isLuciElement(styleEl)) continue;
    const id = styleEl.getAttribute('data-vite-dev-id')?.trim();
    if (id) loaded.add(id);
  }
  for (const linkEl of Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'))) {
    if (isLuciElement(linkEl)) continue;
    const href = linkEl.getAttribute('href')?.trim();
    if (href) loaded.add(href);
  }
  return [...loaded];
}
const SKELETON_RE = /(?:skeleton|shimmer|placeholder)/i;

function isSkeletonElement(el: Element): boolean {
  if (typeof el.hasAttribute !== 'function' || typeof el.getAttribute !== 'function') return false;
  if (el.hasAttribute('data-skeleton') || el.hasAttribute('data-placeholder')) return true;
  if (el.getAttribute('aria-busy') === 'true') return true;
  const cls = typeof (el as HTMLElement).className === 'string'
    ? (el as HTMLElement).className
    : (el.getAttribute('class') ?? '');
  if (cls && SKELETON_RE.test(cls)) return true;
  const id = el.getAttribute('id') ?? '';
  if (id && SKELETON_RE.test(id)) return true;
  const testId = el.getAttribute('data-testid') ?? '';
  if (testId && SKELETON_RE.test(testId)) return true;
  return false;
}

function isAriaHiddenSkeleton(el: Element): boolean {
  const hiddenHost = el.getAttribute('aria-hidden') === 'true' ? el : el.closest('[aria-hidden="true"]');
  if (!hiddenHost) return false;
  return isSkeletonElement(el) || isSkeletonElement(hiddenHost);
}

function isInsideBody(body: Element, el: Element): boolean {
  if (body.contains(el)) return true;
  let root = el.getRootNode?.();
  while (root && root !== body.ownerDocument && 'host' in root && root.host instanceof Element) {
    if (body.contains(root.host)) return true;
    root = root.host.getRootNode?.();
  }
  return false;
}

const BLINK_SAFE_ID_RE = /^[A-Za-z][\w-]*$/;
const looksHashedBlinkId = (id: string): boolean =>
  /\d{3,}|[a-z]+[A-Z0-9][a-zA-Z0-9]{4,}|_[a-z0-9]{5,}$/i.test(id) && /\d/.test(id);

function createCheapSelectorBuilder(doc: Document): (el: Element) => string {
  const idCountsByRoot = new Map<Node, Map<string, number>>();
  const nthCache = new WeakMap<Node, WeakMap<Element, number>>();
  const innerCache = new WeakMap<Element, string>();
  const fullCache = new WeakMap<Element, string>();

  const getIdCounts = (root: Document | ShadowRoot): Map<string, number> => {
    let counts = idCountsByRoot.get(root);
    if (counts) return counts;
    counts = new Map<string, number>();
    try {
      for (const node of Array.from(root.querySelectorAll('[id]'))) {
        const id = (node as Element).id || node.getAttribute('id') || '';
        if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    } catch {
      // ignore roots without querySelectorAll('[id]')
    }
    idCountsByRoot.set(root, counts);
    return counts;
  };

  const getNthOfType = (el: Element, root: Document | ShadowRoot): number => {
    const container: Node = el.parentElement ?? root;
    let childMap = nthCache.get(container);
    if (!childMap) {
      childMap = new WeakMap<Element, number>();
      const tagCounts = new Map<string, number>();
      const children = 'children' in container ? Array.from((container as Element | ShadowRoot).children) : [];
      for (const child of children) {
        const t = child.tagName.toLowerCase();
        const n = (tagCounts.get(t) ?? 0) + 1;
        tagCounts.set(t, n);
        childMap.set(child, n);
      }
      nthCache.set(container, childMap);
    }
    return childMap.get(el) ?? 1;
  };

  const selectorInner = (el: Element, root: Document | ShadowRoot): string => {
    const cached = innerCache.get(el);
    if (cached) return cached;
    const tag = el.tagName.toLowerCase();
    if (root === doc && el === doc.documentElement) {
      innerCache.set(el, 'html');
      return 'html';
    }
    if (root === doc && el === doc.body) {
      const bodyId = el.id || el.getAttribute('id') || '';
      const res = bodyId && BLINK_SAFE_ID_RE.test(bodyId) && !looksHashedBlinkId(bodyId) && getIdCounts(root).get(bodyId) === 1
        ? `#${bodyId}`
        : 'body';
      innerCache.set(el, res);
      return res;
    }
    const id = el.id || el.getAttribute('id') || '';
    if (id && BLINK_SAFE_ID_RE.test(id) && !looksHashedBlinkId(id) && getIdCounts(root).get(id) === 1) {
      const res = `#${id}`;
      innerCache.set(el, res);
      return res;
    }
    const nth = `${tag}:nth-of-type(${getNthOfType(el, root)})`;
    const parent = el.parentElement;
    const res = parent ? `${selectorInner(parent, root)} > ${nth}` : nth;
    innerCache.set(el, res);
    return res;
  };

  const cheapSelectorFor = (el: Element): string => {
    const cached = fullCache.get(el);
    if (cached) return cached;
    const elRoot = (el.getRootNode?.() ?? doc) as Document | ShadowRoot;
    let res: string;
    if (elRoot !== doc && 'host' in elRoot && elRoot.host instanceof Element) {
      res = `${cheapSelectorFor(elRoot.host)} >> ${selectorInner(el, elRoot)}`;
    } else {
      res = selectorInner(el, doc);
    }
    fullCache.set(el, res);
    return res;
  };

  return cheapSelectorFor;
}

function isBlinkSkippedKind(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (INLINE_FORMATTING_TAGS.has(tag)) return true;
  return (el.namespaceURI === 'http://www.w3.org/2000/svg' && tag !== 'svg')
    || (SVG_INTERNAL_TAGS.has(tag) && Boolean(el.closest('svg')));
}

/**
 * Determine whether `el` is an eligible element for Blink rolling baselines (plan §3.1 C).
 */
export function isEligibleBlinkElement(
  el: Element,
  doc: Document,
  options: {
    cs?: CSSStyleDeclaration;
    rect?: Pick<DOMRect, 'width' | 'height'>;
    forceInclude?: boolean;
  } = {}
): boolean {
  const tag = el.tagName.toLowerCase();
  if (SKIP_ELEMENT_TAGS.has(tag)) return false;
  if (isLuciElement(el)) return false;
  if (doc.body && el !== doc.body && !isInsideBody(doc.body, el)) return false;

  const rect = options.rect ?? el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;

  const cs = options.cs ?? (doc.defaultView ?? window).getComputedStyle(el);
  if (cs.display === 'none') return false;

  if (options.forceInclude) return true;

  if (isAriaHiddenSkeleton(el)) {
    return false;
  }
  if (isBlinkSkippedKind(el)) return false;

  return true;
}

/**
 * Apply the element cap (`BLINK_ELEMENT_CAP = 5000` by default): pick in-viewport elements first,
 * restore DOM order, and report `"the rest are below the fold"` or `"the page is too large"`.
 */
export function selectCappedElements<
  T extends { rect: { left: number; top: number; right: number; bottom: number }; domOrder: number }
>(
  items: readonly T[],
  viewport: { width: number; height: number },
  cap: number = BLINK_ELEMENT_CAP
): {
  selected: T[];
  totalEligible: number;
  coverage?: { checked: number; total: number; reason: BlinkCoverageReason };
} {
  const totalEligible = items.length;
  if (totalEligible <= cap) {
    return { selected: [...items], totalEligible };
  }

  const inViewport: T[] = [];
  const outOfViewport: T[] = [];
  for (const item of items) {
    const r = item.rect;
    const visible = r.bottom > 0 && r.top < viewport.height && r.right > 0 && r.left < viewport.width;
    if (visible) inViewport.push(item);
    else outOfViewport.push(item);
  }

  const picked = [...inViewport, ...outOfViewport].slice(0, cap);
  const pickedSet = new Set(picked);
  const skipped = items.filter(it => !pickedSet.has(it));
  const allBelowFold = skipped.every(it => it.rect.top >= viewport.height);
  const reason: BlinkCoverageReason = allBelowFold ? 'the rest are below the fold' : 'the page is too large';

  picked.sort((a, b) => a.domOrder - b.domOrder);
  return {
    selected: picked,
    totalEligible,
    coverage: { checked: picked.length, total: totalEligible, reason }
  };
}

export interface SettleFilterInput {
  /** An agent's turn is being compared: only the viewport rule applies. */
  inEditTurn: boolean;
  lastUserInputAt: number;
  now: number;
  inputGuardMs?: number;
  styleMutatedDuringSettle: boolean;
  hasActiveCssAnimation: boolean;
  viewportBefore: { width: number; height: number };
  viewportAfter: { width: number; height: number };
  viewportResetPx?: number;
}

/** Pure stay-quiet / viewport-reset decision from settle and user-input signals (plan §3.1 E). */
export function evaluateSettleFilter(signals: SettleFilterInput): {
  action: 'reset-quiet' | 'stay-quiet' | 'proceed';
  reason?: string;
} {
  const resetPx = signals.viewportResetPx ?? BLINK_VIEWPORT_RESET_PX;
  if (
    Math.abs(signals.viewportAfter.width - signals.viewportBefore.width) >= resetPx
    || Math.abs(signals.viewportAfter.height - signals.viewportBefore.height) >= resetPx
  ) {
    return { action: 'reset-quiet', reason: 'viewport-resized' };
  }

  const guardMs = signals.inputGuardMs ?? BLINK_INPUT_GUARD_MS;
  if (!signals.inEditTurn) {
    if (signals.now - signals.lastUserInputAt < guardMs) {
      return { action: 'stay-quiet', reason: 'user-input-guard' };
    }
    if (signals.styleMutatedDuringSettle) {
      return { action: 'stay-quiet', reason: 'style-attribute-animated' };
    }
    if (signals.hasActiveCssAnimation) {
      return { action: 'stay-quiet', reason: 'css-animation-active' };
    }
  }

  return { action: 'proceed' };
}

/** Compute oldest active tab baseline across peers on the same origin. Always picks the older time when in doubt. */
export function computeOldestTabBaselineAt(
  entries: Readonly<Record<string, { baselineAt: number; lastSeenAt: number }>>,
  selfBaselineAt: number,
  now: number,
  staleMs: number = BLINK_TAB_STALE_MS
): number {
  let oldest = selfBaselineAt;
  for (const entry of Object.values(entries)) {
    if (!entry || typeof entry.baselineAt !== 'number' || typeof entry.lastSeenAt !== 'number') continue;
    if (now - entry.lastSeenAt > staleMs) continue;
    if (entry.baselineAt < oldest) oldest = entry.baselineAt;
  }
  return oldest;
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  return str.length;
}

interface PackedPayload {
  v: 2;
  lost?: boolean;
  lostInTurn?: boolean;
  route: string;
  serverBaselineAt: number;
  allReadable?: boolean;
  viewport?: { width: number; height: number };
  coverage?: { checked: number; total: number; reason: BlinkCoverageReason };
  strings?: string[];
  sheetRules?: Record<string, number[]>;
  /** [unreadable, value, sheetFile, ruleText, inline, differsFromParent] as string indexes and 0/1 flags. */
  declPool?: Record<string, [number, number?, number?, number?, number?, number?]>[];
  stylePool?: Record<string, string>[];
  peekPool?: Record<string, string>[];
  elements?: unknown[];
}

function internString(list: string[], map: Map<string, number>, val: string): number {
  const hit = map.get(val);
  if (hit !== undefined) return hit;
  const idx = list.length;
  list.push(val);
  map.set(val, idx);
  return idx;
}

function internStyleObj(
  pool: Record<string, string>[],
  poolMap: Map<string, number>,
  obj: Readonly<Record<string, string>>
): number {
  const keys = Object.keys(obj).sort();
  if (keys.length === 0) return -1;
  const sorted: Record<string, string> = {};
  for (const k of keys) sorted[k] = obj[k]!;
  const sig = JSON.stringify(sorted);
  const hit = poolMap.get(sig);
  if (hit !== undefined) return hit;
  const idx = pool.length;
  pool.push(sorted);
  poolMap.set(sig, idx);
  return idx;
}

function createPackerContext(baseline: BlinkStoredBaseline) {
  const strings: string[] = [];
  const strMap = new Map<string, number>();
  const sIdx = (v: string) => internString(strings, strMap, v);

  const declPool: Record<string, [number, number?, number?, number?, number?, number?]>[] = [];
  const declPoolMap = new Map<string, number>();
  const stylePool: Record<string, string>[] = [];
  const stylePoolMap = new Map<string, number>();
  const peekPool: Record<string, string>[] = [];
  const peekPoolMap = new Map<string, number>();

  const packedSheetRules: Record<string, number[]> = {};
  for (const [sheet, rules] of Object.entries(baseline.sheetRules)) {
    packedSheetRules[String(sIdx(sheet))] = rules.map(r => sIdx(r));
  }

  const selectorByKey = new Map<string, string>();
  const packDeclRecord = (declMap: Readonly<Record<string, BlinkDeclaredProperty>> | undefined): number => {
    if (!declMap) return -1;
    const declKeys = Object.keys(declMap).sort();
    if (declKeys.length === 0) return -1;
    const packedDecl: Record<string, [number, number?, number?, number?, number?, number?]> = {};
    for (const prop of declKeys) {
      const d = declMap[prop]!;
      if (d.unreadable) {
        packedDecl[String(sIdx(prop))] = [1];
      } else {
        const valId = sIdx(d.value);
        if (d.differsFromParent) {
          packedDecl[String(sIdx(prop))] = [
            0,
            valId,
            d.rule ? sIdx(d.rule.sheetFile) : -1,
            d.rule ? sIdx(d.rule.ruleText) : -1,
            d.inline ? 1 : 0,
            1
          ];
        } else if (d.rule) {
          packedDecl[String(sIdx(prop))] = [0, valId, sIdx(d.rule.sheetFile), sIdx(d.rule.ruleText), d.inline ? 1 : 0];
        } else if (d.inline) {
          packedDecl[String(sIdx(prop))] = [0, valId, -1, -1, 1];
        } else {
          packedDecl[String(sIdx(prop))] = [0, valId];
        }
      }
    }
    const declSig = JSON.stringify(packedDecl);
    const hit = declPoolMap.get(declSig);
    if (hit !== undefined) return hit;
    const id = declPool.length;
    declPool.push(packedDecl);
    declPoolMap.set(declSig, id);
    return id;
  };

  const packOneElement = (el: BlinkElementState): unknown[] => {
    const declId = packDeclRecord(el.declared);
    const untracedDeclId = packDeclRecord(el.untracedDeclared);

    const parentSel = el.parentKey ? selectorByKey.get(el.parentKey) : undefined;
    let packedSel = el.selector;
    if (parentSel) {
      if (el.selector.startsWith(`${parentSel} > `)) {
        packedSel = `>${el.selector.slice(parentSel.length + 3)}`;
      } else if (el.selector.startsWith(`${parentSel} >> `)) {
        packedSel = `>>${el.selector.slice(parentSel.length + 4)}`;
      }
    }

    const attrs: Record<string, number> = {};
    for (const [k, v] of Object.entries(el.attributes)) attrs[k] = sIdx(v);
    const peekMap = baseline.peekExtra?.[el.structuralKey];
    const peekId = peekMap ? internStyleObj(peekPool, peekPoolMap, peekMap) : -1;
    const packedInteraction = el.interactionProps?.length ? el.interactionProps.map(sIdx) : undefined;
    const trailingSlots: unknown[] = el.contentHash
      ? [packedInteraction ?? [], untracedDeclId, el.contentHash]
      : untracedDeclId >= 0
      ? [packedInteraction ?? [], untracedDeclId]
      : (packedInteraction ? [packedInteraction] : []);

    return [
      el.structuralKey,
      el.parentKey,
      el.name,
      el.component ?? '',
      packedSel,
      el.sourceFile ? sIdx(el.sourceFile) : -1,
      el.sourceLine ?? -1,
      el.ownerFiles.map(sIdx),
      (el.componentStylesheets ?? []).map(sIdx),
      [round1(el.rect.left), round1(el.rect.top), round1(el.rect.width), round1(el.rect.height)],
      el.containerId ?? '',
      el.inFlexOrGrid ? 1 : 0,
      el.domOrder,
      declId,
      internStyleObj(stylePool, stylePoolMap, el.styles),
      el.classes.map(sIdx),
      attrs,
      el.inlineStyle ?? '',
      el.hasRuntimeStyleMutation ? 1 : 0,
      el.ownText,
      el.textFingerprint ?? '',
      (el.matchedRules ?? []).map(r => [sIdx(r.sheetFile), sIdx(r.ruleText)]),
      el.animatedQuiet ? 1 : 0,
      peekId,
      ...trailingSlots
    ];
  };

  const finalize = (elements: unknown[], maxBytes: number): { json: string; bytes: number; withinLimit: boolean } => {
    const payload: PackedPayload = {
      v: 2,
      route: baseline.route,
      serverBaselineAt: baseline.serverBaselineAt,
      allReadable: baseline.allReadable,
      viewport: baseline.viewport,
      ...(baseline.coverage ? { coverage: baseline.coverage } : {}),
      ...(baseline.lostInTurn ? { lostInTurn: true } : {}),
      strings,
      sheetRules: packedSheetRules,
      declPool,
      stylePool,
      peekPool,
      elements
    };
    const json = JSON.stringify(payload);
    const bytes = utf8ByteLength(json);
    return { json, bytes, withinLimit: bytes <= maxBytes };
  };

  return { selectorByKey, packOneElement, finalize };
}

/** Pack a rolling baseline compactly for `sessionStorage` (rule lists once per sheet, pooled styles/paths, <= 512 KB). */
export function packRollingBaseline(
  baseline: BlinkStoredBaseline,
  maxBytes: number = BLINK_STORAGE_MAX_BYTES
): { json: string; bytes: number; withinLimit: boolean } {
  const ctx = createPackerContext(baseline);
  for (const el of baseline.elements) {
    ctx.selectorByKey.set(el.structuralKey, el.selector);
  }
  const elements = baseline.elements.map(ctx.packOneElement);
  return ctx.finalize(elements, maxBytes);
}

/** Async chunked version of `packRollingBaseline` (yields every <= 40 ms). */
export async function packRollingBaselineChunked(
  baseline: BlinkStoredBaseline,
  maxBytes: number = BLINK_STORAGE_MAX_BYTES,
  options: BlinkChunkOptions = {}
): Promise<{ json: string; bytes: number; withinLimit: boolean }> {
  const maybeYield = createBlinkChunkYielder(options);
  const ctx = createPackerContext(baseline);
  for (const el of baseline.elements) {
    await maybeYield();
    ctx.selectorByKey.set(el.structuralKey, el.selector);
  }
  const elements: unknown[] = [];
  for (const el of baseline.elements) {
    await maybeYield();
    elements.push(ctx.packOneElement(el));
  }
  await (options.yieldFn ?? (() => new Promise<void>(resolve => setTimeout(resolve, 0))))();
  return ctx.finalize(elements, maxBytes);
}

/** Unpack a `sessionStorage` baseline entry; returns `{ lost: true }` when reload lost it. */
export function unpackRollingBaseline(
  json: string,
  expectedRoute?: string
): BlinkStoredBaseline | { lost: true; route: string; serverBaselineAt: number } | null {
  try {
    const parsed = JSON.parse(json) as PackedPayload;
    if (!parsed || parsed.v !== 2) return null;
    if (expectedRoute !== undefined && parsed.route !== expectedRoute) return null;
    if (parsed.lost) {
      return { lost: true, route: parsed.route, serverBaselineAt: parsed.serverBaselineAt };
    }
    const strings = parsed.strings ?? [];
    const strAt = (idx: number): string => (idx >= 0 && idx < strings.length ? strings[idx]! : '');

    const sheetRules: Record<string, string[]> = {};
    for (const [k, idxs] of Object.entries(parsed.sheetRules ?? {})) {
      const sheet = strAt(Number(k));
      if (sheet) sheetRules[sheet] = idxs.map(strAt);
    }

    const declPool = parsed.declPool ?? [];
    const stylePool = parsed.stylePool ?? [];
    const peekPool = parsed.peekPool ?? [];
    const peekExtra: Record<string, Record<string, string>> = {};
    const allReadable = parsed.allReadable !== false;

    const unpackRawDeclObj = (rawDecl: Record<string, [number, number?, number?, number?, number?, number?]>): Record<string, BlinkDeclaredProperty> => {
      const declared: Record<string, BlinkDeclaredProperty> = {};
      for (const [propIdxStr, dv] of Object.entries(rawDecl)) {
        const prop = strAt(Number(propIdxStr));
        if (!prop) continue;
        if (dv[0] === 1) {
          declared[prop] = { value: '', unreadable: true };
        } else {
          const entry: BlinkDeclaredProperty = { value: strAt(dv[1] ?? -1) };
          if (typeof dv[2] === 'number' && dv[2] >= 0) {
            entry.rule = { sheetFile: strAt(dv[2]), ruleText: strAt(dv[3] ?? -1) };
          }
          if (dv[4] === 1) entry.inline = true;
          if (dv[5] === 1) entry.differsFromParent = true;
          declared[prop] = entry;
        }
      }
      return declared;
    };
    const rawUnpackedDeclPool = declPool.map(unpackRawDeclObj);
    const fillTracedUnreadable = (base: Record<string, BlinkDeclaredProperty>): Record<string, BlinkDeclaredProperty> => {
      if (allReadable) return base;
      const out = { ...base };
      for (const prop of BLINK_TRACED_PROPS) {
        if (!out[prop]) out[prop] = { value: '', unreadable: true };
      }
      return out;
    };
    const unpackedDeclPool = allReadable ? rawUnpackedDeclPool : rawUnpackedDeclPool.map(fillTracedUnreadable);
    const emptyDecl: Record<string, BlinkDeclaredProperty> = !allReadable ? fillTracedUnreadable({}) : {};

    const rawSelByKey = new Map<string, { raw: string; parentKey: string }>();
    for (const raw of parsed.elements ?? []) {
      const t = raw as [string, string, unknown, unknown, string];
      rawSelByKey.set(t[0], { raw: t[4], parentKey: t[1] });
    }
    const resolvedSelByKey = new Map<string, string>();
    const resolveSelector = (key: string, visiting = new Set<string>()): string => {
      const hit = resolvedSelByKey.get(key);
      if (hit !== undefined) return hit;
      const entry = rawSelByKey.get(key);
      if (!entry) return '';
      const { raw, parentKey } = entry;
      let full = raw;
      if (parentKey && !visiting.has(key) && (raw.startsWith('>>') || raw.startsWith('>'))) {
        visiting.add(key);
        const parentFull = resolveSelector(parentKey, visiting);
        if (parentFull) {
          full = raw.startsWith('>>') ? `${parentFull} >> ${raw.slice(2)}` : `${parentFull} > ${raw.slice(1)}`;
        }
      }
      resolvedSelByKey.set(key, full);
      return full;
    };

    const elements: BlinkElementState[] = (parsed.elements ?? []).map(raw => {
      const t = raw as [
        string, string, string, string, string, number, number, number[], number[],
        [number, number, number, number], string, number, number,
        number,
        number, number[], Record<string, number>, string, number, string, string,
        [number, number][], number, number, number[]?, number?, string?
      ];
      const declIdx = t[13];
      const declared = declIdx >= 0 && declIdx < unpackedDeclPool.length
        ? unpackedDeclPool[declIdx]!
        : emptyDecl;
      const untracedDeclIdx = typeof t[25] === 'number' ? t[25] : -1;
      const untracedDeclared = untracedDeclIdx >= 0 && untracedDeclIdx < rawUnpackedDeclPool.length
        ? rawUnpackedDeclPool[untracedDeclIdx]
        : undefined;

      const attributes: Record<string, string> = {};
      for (const [k, vIdx] of Object.entries(t[16] ?? {})) attributes[k] = strAt(vIdx);

      const styleIdx = t[14];
      const styles = styleIdx >= 0 && styleIdx < stylePool.length ? { ...stylePool[styleIdx]! } : {};
      const peekIdx = t[23];
      if (peekIdx >= 0 && peekIdx < peekPool.length) {
        peekExtra[t[0]] = { ...peekPool[peekIdx]! };
      }

      const matchedRules: BlinkRuleMatch[] = (t[21] ?? []).map(([sf, rt]) => ({
        sheetFile: strAt(sf),
        ruleText: strAt(rt)
      }));
      const interactionProps = (t[24] ?? []).map(strAt).filter(Boolean);

      return {
        structuralKey: t[0],
        parentKey: t[1],
        name: t[2],
        ...(t[3] ? { component: t[3] } : {}),
        selector: resolveSelector(t[0]),
        sourceFile: t[5] >= 0 ? strAt(t[5]) : null,
        sourceLine: t[6] >= 0 ? t[6] : null,
        ownerFiles: (t[7] ?? []).map(strAt).filter(Boolean),
        componentStylesheets: (t[8] ?? []).map(strAt).filter(Boolean),
        rect: { left: t[9][0], top: t[9][1], width: t[9][2], height: t[9][3] },
        ...(t[10] ? { containerId: t[10] } : {}),
        ...(t[11] === 1 ? { inFlexOrGrid: true } : {}),
        domOrder: t[12],
        declared,
        ...(untracedDeclared ? { untracedDeclared } : {}),
        styles,
        classes: (t[15] ?? []).map(strAt).filter(Boolean),
        attributes,
        ...(t[17] ? { inlineStyle: t[17] } : {}),
        ...(t[18] === 1 ? { hasRuntimeStyleMutation: true } : {}),
        ownText: t[19],
        ...(t[20] ? { textFingerprint: t[20] } : {}),
        ...(t[26] ? { contentHash: t[26] } : {}),
        ...(matchedRules.length ? { matchedRules } : {}),
        ...(t[22] === 1 ? { animatedQuiet: true } : {}),
        ...(interactionProps.length ? { interactionProps } : {})
      };
    });

    return {
      version: 1,
      route: parsed.route,
      serverBaselineAt: parsed.serverBaselineAt,
      allReadable,
      viewport: parsed.viewport ?? { width: 0, height: 0 },
      ...(parsed.coverage ? { coverage: parsed.coverage } : {}),
      ...(parsed.lostInTurn ? { lostInTurn: true } : {}),
      sheetRules,
      elements,
      peekExtra
    };
  } catch {
    return null;
  }
}

/** Build the `POST /blink/summary` payload (capped at 20 findings with at least one per edited file, plus a `files` summary). */
export function buildBlinkSummaryPayload(
  result: BlinkClassificationResult,
  pageUrl: string,
  updatedAt: string = new Date().toISOString()
): BlinkSummary {
  const allFindings: BlinkSummaryFinding[] = [];

  for (const se of result.sideEffects) {
    allFindings.push({
      bucket: 'side-effect',
      name: se.name,
      selector: se.selector,
      sourceFile: se.sourceFile ?? null,
      ...(se.editedFile ? { editedFile: se.editedFile } : {}),
      reason: se.reason,
      insideCount: se.descendantCount
    });
  }
  for (const af of result.askedFor) {
    allFindings.push({
      bucket: 'asked-for',
      name: af.name,
      selector: af.selector,
      sourceFile: af.sourceFile ?? null,
      ...(af.editedFile ? { editedFile: af.editedFile } : {}),
      reason: 'Asked for',
      insideCount: af.descendantCount ?? 0
    });
  }
  for (const ma of result.movedAlong) {
    allFindings.push({
      bucket: 'moved-along',
      name: ma.name,
      selector: ma.selector,
      sourceFile: null,
      reason: ma.reason,
      insideCount: 0
    });
  }
  for (const grp of result.externalNotChecked) {
    for (const item of grp.items) {
      const editedFile = item.externalFile ?? grp.file ?? null;
      allFindings.push({
        bucket: 'not-checked',
        name: item.name,
        selector: item.selector,
        sourceFile: item.externalFile ?? null,
        ...(editedFile ? { editedFile } : {}),
        reason: grp.message,
        insideCount: 0
      });
    }
  }
  for (const item of result.unattributedNotChecked) {
    const editedFile = item.untracedFile ?? item.externalFile ?? null;
    allFindings.push({
      bucket: 'not-checked',
      name: item.name,
      selector: item.selector,
      sourceFile: null,
      ...(editedFile ? { editedFile } : {}),
      reason: item.reason ?? result.unattributedMessage ?? BLINK_TEXT.unattributedNotChecked(1),
      insideCount: item.descendantCount ?? 0
    });
  }
  for (const item of result.sharedPageChanges ?? []) {
    const editedFile = result.sharedFile ?? null;
    allFindings.push({
      bucket: 'not-checked',
      name: item.name,
      selector: item.selector,
      sourceFile: item.sourceFile ?? null,
      ...(editedFile ? { editedFile } : {}),
      reason: result.summaryLine ?? BLINK_TEXT.unattributedNotChecked(1),
      insideCount: 0
    });
  }

  const fileMap = new Map<string, BlinkSummaryFile>();
  for (const f of allFindings) {
    if (!f.editedFile) continue;
    let entry = fileMap.get(f.editedFile);
    if (!entry) {
      entry = { file: f.editedFile, askedFor: 0, movedAlong: 0, sideEffects: 0, notChecked: 0 };
      fileMap.set(f.editedFile, entry);
    }
    if (f.bucket === 'asked-for') entry.askedFor += 1;
    else if (f.bucket === 'moved-along') entry.movedAlong += 1;
    else if (f.bucket === 'side-effect') entry.sideEffects += 1;
    else entry.notChecked += 1;
  }
  const files = [...fileMap.values()];

  const MAX_FINDINGS = 20;
  // R-7: every edited file first, then not checked, Side effects, Asked for, and Moved along only in slots left over.
  // R-7b: findings are written in the order they are kept.
  const bucketRank: Record<BlinkSummaryFinding['bucket'], number> = {
    'not-checked': 0,
    'side-effect': 1,
    'asked-for': 2,
    'moved-along': 3
  };
  const byRank = allFindings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => bucketRank[a.f.bucket] - bucketRank[b.f.bucket] || a.i - b.i);
  const selected = new Set<number>();
  const keptOrder: number[] = [];
  const keep = (i: number) => {
    if (selected.has(i)) return;
    selected.add(i);
    keptOrder.push(i);
  };
  const representedFiles = new Set<string>();
  for (const { f, i } of byRank) {
    if (selected.size >= MAX_FINDINGS) break;
    if (f.editedFile && !representedFiles.has(f.editedFile)) {
      representedFiles.add(f.editedFile);
      keep(i);
    }
  }
  for (const { i } of byRank) {
    if (selected.size >= MAX_FINDINGS) break;
    keep(i);
  }
  const findings: BlinkSummaryFinding[] = keptOrder.map(i => allFindings[i]!);
  let leftOut: BlinkSummary['leftOut'];
  if (allFindings.length > MAX_FINDINGS) {
    const counted = { notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 0 };
    allFindings.forEach((f, i) => {
      if (selected.has(i)) return;
      if (f.bucket === 'not-checked') counted.notChecked += 1;
      else if (f.bucket === 'side-effect') counted.sideEffects += 1;
      else if (f.bucket === 'asked-for') counted.askedFor += 1;
      else counted.movedAlong += 1;
    });
    leftOut = counted;
  }

  const notChecked =
    result.unattributedNotChecked.length
    + (result.sharedPageChanges?.length ?? 0)
    + result.externalNotChecked.reduce((sum, g) => sum + g.count, 0);

  return {
    version: 1,
    updatedAt,
    pageUrl: stripUrlQueryAndHash(pageUrl),
    status: result.status,
    summaryLine: result.summaryLine && result.summaryLine.trim().length > 0 ? result.summaryLine : null,
    counts: {
      askedFor: result.askedFor.length,
      movedAlong: result.movedAlong.length,
      sideEffects: result.sideEffects.length,
      notChecked
    },
    findings,
    files,
    ...(leftOut ? { leftOut } : {})
  };
}

function collectPeekKeys(result: BlinkClassificationResult): string[] {
  return [
    ...result.sideEffects.map(s => s.structuralKey),
    ...result.askedFor.map(a => a.structuralKey),
    ...result.movedAlong.map(m => m.structuralKey),
    ...result.externalNotChecked.flatMap(g => g.items.map(i => i.structuralKey)),
    ...(result.sharedPageChanges ?? []).map(c => c.structuralKey)
  ];
}

function addPeekStyleEntry(
  key: string,
  beforeByKey: ReadonlyMap<string, BlinkElementState>,
  afterByKey: ReadonlyMap<string, BlinkElementState>,
  beforeExtra: Readonly<Record<string, Record<string, string>>> | undefined,
  afterExtra: Readonly<Record<string, Record<string, string>>> | undefined,
  out: Record<string, Record<string, StyleChange>>
): void {
  const b = beforeByKey.get(key);
  const a = afterByKey.get(key);
  if (!b || !a) return;
  const mergedBefore = { ...b.styles, ...(beforeExtra?.[key] ?? {}) };
  const mergedAfter = { ...a.styles, ...(afterExtra?.[key] ?? {}) };
  const diffs = compareStyleMaps(mergedBefore, mergedAfter);
  if (diffs.length === 0) return;
  const map: Record<string, StyleChange> = {};
  for (const d of diffs) {
    if (d.before || d.after) {
      map[d.property] = { before: d.before || 'initial', after: d.after || 'initial' };
    }
  }
  if (Object.keys(map).length > 0) out[key] = map;
}

/** Build per-row computed before/after style maps for `Blink before/after` peek. */
export function buildPeekStylesMap(
  result: BlinkClassificationResult,
  beforeEls: readonly BlinkElementState[],
  afterEls: readonly BlinkElementState[],
  beforeExtra?: Readonly<Record<string, Record<string, string>>>,
  afterExtra?: Readonly<Record<string, Record<string, string>>>
): Record<string, Record<string, StyleChange>> {
  const beforeByKey = new Map(beforeEls.map(e => [e.structuralKey, e]));
  const afterByKey = new Map(afterEls.map(e => [e.structuralKey, e]));
  const keys = collectPeekKeys(result);
  const out: Record<string, Record<string, StyleChange>> = {};
  for (const key of keys) {
    addPeekStyleEntry(key, beforeByKey, afterByKey, beforeExtra, afterExtra, out);
  }
  return out;
}

/** Async chunked version of `buildPeekStylesMap` (yields every <= 40 ms). */
export async function buildPeekStylesMapChunked(
  result: BlinkClassificationResult,
  beforeEls: readonly BlinkElementState[],
  afterEls: readonly BlinkElementState[],
  beforeExtra?: Readonly<Record<string, Record<string, string>>>,
  afterExtra?: Readonly<Record<string, Record<string, string>>>,
  options: BlinkChunkOptions = {}
): Promise<Record<string, Record<string, StyleChange>>> {
  const maybeYield = createBlinkChunkYielder(options);
  const beforeByKey = new Map<string, BlinkElementState>();
  for (const e of beforeEls) {
    await maybeYield();
    beforeByKey.set(e.structuralKey, e);
  }
  const afterByKey = new Map<string, BlinkElementState>();
  for (const e of afterEls) {
    await maybeYield();
    afterByKey.set(e.structuralKey, e);
  }
  const keys = collectPeekKeys(result);
  const out: Record<string, Record<string, StyleChange>> = {};
  for (const key of keys) {
    await maybeYield();
    addPeekStyleEntry(key, beforeByKey, afterByKey, beforeExtra, afterExtra, out);
  }
  return out;
}

function readOwnText(el: Element): string {
  let text = '';
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) text += ` ${child.textContent ?? ''}`;
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function readElementDisplayName(el: Element, component: string | undefined, isComponentRoot: boolean): string {
  const dataComp = el.getAttribute('data-component')?.trim();
  if (dataComp) return dataComp;
  if (isComponentRoot && component) return component;
  const ariaLabel = el.getAttribute('aria-label')?.trim();
  if (ariaLabel) return ariaLabel;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy && el.ownerDocument) {
    const labelText = labelledBy
      .split(/\s+/)
      .map(id => el.ownerDocument.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .slice(0, 40);
    if (labelText) return labelText;
  }
  const tag = el.tagName.toLowerCase();
  if (LANDMARK_NAMES[tag]) return LANDMARK_NAMES[tag]!;
  const own = readOwnText(el);
  if (own) return own.slice(0, 40);
  // A heading names the element only when it is written in the same component, never a nested one (R-6).
  // An element outside every component is named only by a heading that is outside every component too.
  const elFiber = nearestComponentFiber(el)?.fiber ?? null;
  for (const heading of Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6'))) {
    const hFiber = nearestComponentFiber(heading)?.fiber ?? null;
    if (hFiber !== elFiber && (hFiber === null || elFiber === null || hFiber['alternate'] !== elFiber)) continue;
    const hText = (heading.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (hText) return hText.slice(0, 40);
  }
  return component || tag;
}

function fallbackReactFiberDetails(
  el: Element,
  typeCache: WeakMap<object, { name: string; file?: string }>
): BlinkFrameworkDetails {
  const fiber = findReactFiber(el);
  if (!fiber) return {};
  const reactKey = fiber['key'] !== undefined && fiber['key'] !== null ? String(fiber['key']) : null;
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = fiber;
  while (cur && typeof cur === 'object' && !seen.has(cur) && chain.length < 40) {
    seen.add(cur);
    chain.push(cur as Record<string, unknown>);
    const rec = cur as Record<string, unknown>;
    cur = rec['_debugOwner'] ?? rec['return'];
  }

  const components: string[] = [];
  const files: string[] = [];
  let source: { file: string; line?: number } | undefined;

  const readSourceFromFiber = (f: Record<string, unknown>): { file: string; line?: number } | undefined => {
    const dbg = f['_debugSource'] as { fileName?: string; lineNumber?: number } | undefined;
    if (dbg?.fileName) return { file: dbg.fileName, ...(typeof dbg.lineNumber === 'number' ? { line: dbg.lineNumber } : {}) };
    return undefined;
  };

  source = readSourceFromFiber(fiber);

  for (let i = 1; i < chain.length; i++) {
    const f = chain[i]!;
    const t = f['type'] as { displayName?: string; name?: string } | string | undefined;
    if (typeof t !== 'function' && (typeof t !== 'object' || t === null)) continue;
    const cached = typeCache.get(t);
    if (cached) {
      components.unshift(cached.name);
      if (cached.file && !files.includes(cached.file)) files.push(cached.file);
      continue;
    }
    const name = t.displayName || t.name;
    if (!name || !/^[A-Z_$]/.test(name)) continue;
    const childSrc = readSourceFromFiber(chain[i - 1]!);
    if (childSrc?.file) {
      typeCache.set(t, { name, file: childSrc.file });
      if (!files.includes(childSrc.file)) files.push(childSrc.file);
    }
    components.unshift(name);
  }

  return {
    ...(components.length ? { components } : {}),
    ...(files.length ? { componentFiles: files } : {}),
    ...(source ? { source } : {}),
    reactKey
  };
}

function nearestComponentFiber(el: Element): { fiber: Record<string, unknown>; reactKey: string | null } | null {
  let cur = findReactFiber(el);
  let steps = 0;
  while (cur && steps++ < 12) {
    const t = cur['type'] as { displayName?: string; name?: string } | string | undefined;
    if (typeof t === 'function' || (typeof t === 'object' && t !== null)) {
      const name = t.displayName || t.name;
      if (name && /^[A-Z_$]/.test(name)) {
        const k = cur['key'];
        return { fiber: cur, reactKey: k !== undefined && k !== null ? String(k) : null };
      }
    }
    cur = (cur['return'] as Record<string, unknown> | null) ?? null;
  }
  return null;
}

function hasRunningCssAnimation(doc: Document): boolean {
  if (typeof doc.getAnimations !== 'function') return false;
  return doc.getAnimations().some(a => {
    if ('transitionProperty' in a || a.playState !== 'running') return false;
    const target = (a.effect as { target?: unknown } | null | undefined)?.target;
    if (target instanceof Element && isLuciElement(target)) return false;
    return true;
  });
}

function readElementComputedProps(cs: CSSStyleDeclaration): {
  styles: Record<string, string>;
  peekExtra: Record<string, string>;
} {
  const styles: Record<string, string> = {};
  for (const prop of BLINK_VISUAL_PROPS) {
    let val = cs.getPropertyValue(prop).trim();
    if (!val) continue;
    if (isFlowAlignmentProperty(prop)) val = normalizeFlowAlignment(prop, val);
    if (!isNothingStyleValue(prop, val)) styles[prop] = compactBlinkStyleValue(prop, val);
  }
  const peekExtra: Record<string, string> = {};
  for (const prop of PEEK_EXTRA_PROPS) {
    const val = cs.getPropertyValue(prop).trim();
    if (val && val !== '0px' && val !== 'none' && val !== 'auto') {
      peekExtra[prop] = val;
    }
  }
  return { styles, peekExtra };
}

function safeQueryDeep(doc: Document, selector: string): Element | null {
  if (!selector) return null;
  try {
    return querySelectorDeep(doc, selector);
  } catch {
    return null;
  }
}

function climbToCapturedElement(
  el: Element,
  doc: Document,
  isCaptured: (candidate: Element) => boolean
): Element | null {
  const win = doc.defaultView ?? window;
  let cur: Element | null = el;
  while (cur) {
    if (isCaptured(cur)) return cur;
    if (win.getComputedStyle(cur).display === 'none') return null;
    const isSvgPart = cur.namespaceURI === 'http://www.w3.org/2000/svg' && cur.tagName.toLowerCase() !== 'svg';
    if (!isSvgPart) {
      const rect = cur.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
    }
    if (!isBlinkSkippedKind(cur)) return null;
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else {
      const root = cur.getRootNode?.();
      cur = root && root !== cur.ownerDocument && 'host' in root && root.host instanceof Element ? root.host : null;
    }
  }
  return null;
}

function isElementConnected(el: Element, doc: Document): boolean {
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  let cur: Element | null = el;
  while (cur) {
    if (cur === doc.body || cur === doc.documentElement) return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasQuietElementChange(before: BlinkElementState, after: BlinkElementState): boolean {
  const bUntraced = before.untracedDeclared ?? {};
  const aUntraced = after.untracedDeclared ?? {};
  const bUKeys = Object.keys(bUntraced);
  const aUKeys = Object.keys(aUntraced);
  return before.ownText !== after.ownText
    || before.classes.join(' ') !== after.classes.join(' ')
    || (before.inlineStyle ?? '') !== (after.inlineStyle ?? '')
    || Math.abs(before.rect.left - after.rect.left) >= 1
    || Math.abs(before.rect.top - after.rect.top) >= 1
    || Math.abs(before.rect.width - after.rect.width) >= 1
    || Math.abs(before.rect.height - after.rect.height) >= 1
    || compareStyleMaps(before.styles, after.styles).length > 0
    || Object.keys(before.declared).length !== Object.keys(after.declared).length
    || Object.keys(before.declared).some(k => before.declared[k]?.value !== after.declared[k]?.value)
    || bUKeys.length !== aUKeys.length
    || bUKeys.some(k => bUntraced[k]?.value !== aUntraced[k]?.value);
}

const INTERACTION_PSEUDO_RE = /(?:^|[^:]):(?:hover|focus|focus-visible|focus-within|active)(?![\w-])/;

const isNestedDeclarationsRule = (
  rule: CSSRule
): rule is CSSRule & { readonly style: CSSStyleDeclaration } =>
  rule.constructor?.name === 'CSSNestedDeclarations';

const isKeyframesRule = (rule: CSSRule): boolean =>
  rule.constructor?.name === 'CSSKeyframesRule';

const RECT_AFFECTING_PROPS = new Set([
  'transform',
  'translate',
  'scale',
  'rotate',
  'zoom',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'inline-size',
  'block-size',
  'min-inline-size',
  'max-inline-size',
  'min-block-size',
  'max-block-size',
  'box-sizing',
  'aspect-ratio',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin-block',
  'margin-inline',
  'margin-block-start',
  'margin-block-end',
  'margin-inline-start',
  'margin-inline-end',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding-block',
  'padding-inline',
  'padding-block-start',
  'padding-block-end',
  'padding-inline-start',
  'padding-inline-end',
  'gap',
  'row-gap',
  'column-gap',
  'border',
  'border-width',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-block-width',
  'border-inline-width',
  'border-block-start-width',
  'border-block-end-width',
  'border-inline-start-width',
  'border-inline-end-width',
  'border-style',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-block-style',
  'border-inline-style',
  'border-block-start-style',
  'border-block-end-style',
  'border-inline-start-style',
  'border-inline-end-style',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-stretch',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-transform',
  'white-space',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'inset-block',
  'inset-inline',
  'inset-block-start',
  'inset-block-end',
  'inset-inline-start',
  'inset-inline-end',
  'display',
  'flex',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'flex-direction',
  'flex-wrap',
  'grid',
  'grid-template',
  'grid-template-columns',
  'grid-template-rows',
  'grid-template-areas',
  'grid-auto-flow',
  'grid-auto-rows',
  'grid-auto-columns',
  'grid-column',
  'grid-row',
  'align-items',
  'align-self',
  'align-content',
  'justify-items',
  'justify-self',
  'justify-content',
  'place-items',
  'place-self',
  'place-content',
  'order',
  'float',
  'clear',
  'vertical-align',
  'overflow',
  'overflow-x',
  'overflow-y',
  'writing-mode',
  'direction',
  'content'
]);

const INTERACTION_PROP_ALIASES: Readonly<Record<string, readonly string[]>> = {
  color: ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'font-size': ['line-height'],
  gap: ['row-gap', 'column-gap'],
  'row-gap': ['gap'],
  'column-gap': ['gap'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  'padding-block-start': ['padding-top'],
  'padding-block-end': ['padding-bottom'],
  'padding-inline-start': ['padding-left'],
  'padding-inline-end': ['padding-right'],
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  'margin-block-start': ['margin-top'],
  'margin-block-end': ['margin-bottom'],
  'margin-inline-start': ['margin-left'],
  'margin-inline-end': ['margin-right'],
  inset: ['top', 'right', 'bottom', 'left'],
  'inset-block-start': ['top'],
  'inset-block-end': ['bottom'],
  'inset-inline-start': ['left'],
  'inset-inline-end': ['right'],
  background: ['background-color', 'background-image'],
  border: [
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'
  ],
  'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-style': ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  'border-radius': [
    'border-top-left-radius', 'border-top-right-radius',
    'border-bottom-right-radius', 'border-bottom-left-radius'
  ],
  'border-block-start-color': ['border-top-color'],
  'border-block-end-color': ['border-bottom-color'],
  'border-inline-start-color': ['border-left-color'],
  'border-inline-end-color': ['border-right-color'],
  'border-block-start-width': ['border-top-width'],
  'border-block-end-width': ['border-bottom-width'],
  'border-inline-start-width': ['border-left-width'],
  'border-inline-end-width': ['border-right-width'],
  'border-block-start-style': ['border-top-style'],
  'border-block-end-style': ['border-bottom-style'],
  'border-inline-start-style': ['border-left-style'],
  'border-inline-end-style': ['border-right-style'],
  'inline-size': ['width'],
  'block-size': ['height'],
  'min-inline-size': ['min-width'],
  'max-inline-size': ['max-width'],
  'min-block-size': ['min-height'],
  'max-block-size': ['max-height']
};

const INHERITED_INTERACTION_PROPS = new Set([
  'color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'visibility',
  'rect'
]);

const isInheritedInteractionProp = (prop: string): boolean =>
  INHERITED_INTERACTION_PROPS.has(prop) || prop === 'font' || prop.startsWith('font-');

function splitTopLevelSelectors(selectorText: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i]!;
    if (quote) {
      if (ch === quote && selectorText[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const part = selectorText.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function expandNestedSelectors(parentSelector: string | null, childSelectorText: string): string[] {
  const childParts = splitTopLevelSelectors(childSelectorText);
  if (!parentSelector) return childParts;
  const parentWrapped = `:is(${parentSelector})`;
  return childParts.map(part => {
    if (!part) return parentSelector;
    if (part.includes('&')) return part.replace(/&/g, parentWrapped);
    return `${parentWrapped} ${part}`;
  });
}

function extractInteractionRuleProps(style: CSSStyleDeclaration): string[] {
  const out = new Set<string>();
  let needsRect = false;
  for (let i = 0; i < style.length; i++) {
    const prop = style[i]!;
    if (!prop) continue;
    out.add(prop);
    if (RECT_AFFECTING_PROPS.has(prop)) needsRect = true;
    const aliases = INTERACTION_PROP_ALIASES[prop];
    if (aliases) {
      for (const alias of aliases) {
        out.add(alias);
        if (RECT_AFFECTING_PROPS.has(alias)) needsRect = true;
      }
    }
  }
  if (needsRect) out.add('rect');
  return [...out];
}

function matchInteractionSelectorInTree(root: Document | ShadowRoot, sel: string): Element[] {
  const host = isShadowRoot(root) ? root.host : null;
  if (host && /^:host\b/.test(sel)) {
    const m = /^:host(?:\(([^)]*)\))?((?::[\w-]+(?:\([^)]*\))?)*)(?:\s*(.*))?$/.exec(sel);
    if (m) {
      const inner = (m[1] ?? '').trim();
      const pseudo = (m[2] ?? '').trim();
      const rest = (m[3] ?? '').trim();
      const hostSel = inner && pseudo ? `:is(${inner})${pseudo}` : (inner || pseudo);
      try {
        if (hostSel && !host.matches(hostSel)) return [];
      } catch {
        return [];
      }
      if (!rest) return [host];
      try {
        return Array.from(root.querySelectorAll(rest));
      } catch {
        return [];
      }
    }
  }
  try {
    return Array.from(root.querySelectorAll(sel));
  } catch {
    return [];
  }
}

function recordInteractionElements(
  root: Document | ShadowRoot,
  selectors: readonly string[],
  props: readonly string[],
  out: Map<Element, Set<string>>
): void {
  for (const sel of selectors) {
    for (const el of matchInteractionSelectorInTree(root, sel)) {
      let set = out.get(el);
      if (!set) {
        set = new Set<string>();
        out.set(el, set);
      }
      for (const p of props) set.add(p);
    }
  }
}

function hasSameDeclaredValue(
  prop: string,
  bDecl: BlinkDeclaredProperty | undefined,
  aDecl: BlinkDeclaredProperty | undefined
): boolean {
  if (bDecl?.unreadable || aDecl?.unreadable) return false;
  if (!bDecl && !aDecl) return true;
  if (!bDecl || !aDecl) return false;
  if (bDecl.value === aDecl.value) return true;
  return compareStyleMaps({ [prop]: bDecl.value }, { [prop]: aDecl.value }).length === 0;
}

function maskMatchedInteractionPair(
  b: BlinkElementState,
  a: BlinkElementState,
  beforePeekExtra: Readonly<Record<string, Record<string, string>>> | undefined,
  afterPeekExtra: Readonly<Record<string, Record<string, string>>> | undefined,
  replacementByAfter: Map<BlinkElementState, BlinkElementState>,
  copiedPeekExtra: Record<string, Record<string, string>> | undefined
): void {
  const bList = b.interactionProps;
  const aList = a.interactionProps;
  if ((!bList || bList.length === 0) && (!aList || aList.length === 0)) return;

  const bSet = new Set(bList ?? []);
  const aSet = new Set(aList ?? []);
  const xorProps: string[] = [];
  for (const p of aSet) {
    if (!bSet.has(p)) xorProps.push(p);
  }
  for (const p of bSet) {
    if (!aSet.has(p)) xorProps.push(p);
  }
  if (xorProps.length === 0) return;

  let nextStyles: Record<string, string> | null = null;
  let nextRect: BlinkElementState['rect'] | null = null;
  let nextExtra: Record<string, string> | null = null;

  for (const prop of xorProps) {
    if (prop === 'rect') {
      nextRect = { ...b.rect };
      continue;
    }
    if (!hasSameDeclaredValue(prop, b.declared[prop], a.declared[prop])) continue;

    if (prop in a.styles || prop in b.styles) {
      nextStyles ??= { ...a.styles };
      if (b.styles[prop] !== undefined) nextStyles[prop] = b.styles[prop]!;
      else delete nextStyles[prop];
    }

    const bExtraMap = beforePeekExtra?.[b.structuralKey];
    const aExtraMap = afterPeekExtra?.[a.structuralKey];
    if ((bExtraMap && prop in bExtraMap) || (aExtraMap && prop in aExtraMap)) {
      nextExtra ??= { ...(aExtraMap ?? {}) };
      if (bExtraMap && bExtraMap[prop] !== undefined) nextExtra[prop] = bExtraMap[prop]!;
      else delete nextExtra[prop];
    }
  }

  if (nextStyles || nextRect) {
    replacementByAfter.set(a, {
      ...a,
      ...(nextStyles ? { styles: nextStyles } : {}),
      ...(nextRect ? { rect: nextRect } : {})
    });
  }
  if (nextExtra && copiedPeekExtra) {
    copiedPeekExtra[a.structuralKey] = nextExtra;
  }
}

/**
 * Return a copy of `afterEls` (and `afterPeekExtra`) with interaction-only `:hover`/`:focus`/`:active`
 * changes replaced by their `before` computed values and rects when the resting declaration is identical.
 */
export async function maskInteractionChangesChunked(
  beforeEls: readonly BlinkElementState[],
  afterEls: readonly BlinkElementState[],
  beforePeekExtra?: Readonly<Record<string, Record<string, string>>>,
  afterPeekExtra?: Readonly<Record<string, Record<string, string>>>,
  options: BlinkChunkOptions = {}
): Promise<{
  afterEls: BlinkElementState[];
  afterPeekExtra?: Record<string, Record<string, string>>;
}> {
  const maybeYield = createBlinkChunkYielder(options);
  const matchRes = await matchBaselineElementsChunked(beforeEls, afterEls, options);
  const replacementByAfter = new Map<BlinkElementState, BlinkElementState>();
  const copiedPeekExtra: Record<string, Record<string, string>> | undefined = afterPeekExtra
    ? { ...afterPeekExtra }
    : undefined;

  for (const { before: b, after: a } of matchRes.matched) {
    await maybeYield();
    maskMatchedInteractionPair(b, a, beforePeekExtra, afterPeekExtra, replacementByAfter, copiedPeekExtra);
  }

  const outAfterEls: BlinkElementState[] = [];
  for (const el of afterEls) {
    await maybeYield();
    outAfterEls.push(replacementByAfter.get(el) ?? el);
  }

  return {
    afterEls: outAfterEls,
    ...(copiedPeekExtra ? { afterPeekExtra: copiedPeekExtra } : {})
  };
}

/** Start the Blink rolling baseline watcher (v0.9, Milestone 1). */
export function startBlinkWatcher(options: BlinkWatcherOptions): BlinkWatcherHandle {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? window;
  const chunkMs = Math.min(BLINK_MAX_CHUNK_MS, Math.max(1, options.chunkMs ?? BLINK_DEFAULT_CHUNK_MS));
  const cap = options.elementCap ?? BLINK_ELEMENT_CAP;
  const debounceMs = options.debounceMs ?? BLINK_SETTLE_DEBOUNCE_MS;
  const followupMs = options.stylesheetFollowupMs ?? BLINK_STYLESHEET_FOLLOWUP_MS;
  const fontsCapMs = options.fontsCapMs ?? BLINK_FONTS_CAP_MS;
  const imgCapMs = options.imgCapMs ?? BLINK_IMG_CAP_MS;
  const transitionCapMs = options.transitionCapMs ?? BLINK_TRANSITION_CAP_MS;
  const rafCapMs = options.rafCapMs ?? BLINK_RAF_CAP_MS;
  const inputGuardMs = options.inputGuardMs ?? BLINK_INPUT_GUARD_MS;
  const storageKey = options.storageKey ?? BLINK_ROLLING_BASELINE_KEY;
  const recordPollMs = options.recordPollMs ?? BLINK_RECORDS_POLL_MS;
  const diskHoldMs = options.diskHoldMs ?? BLINK_DISK_HOLD_MS;
  const hotReloadWaitMs = options.hotReloadWaitMs ?? BLINK_HOT_RELOAD_WAIT_MS;
  const nowClock = options.now ?? Date.now;
  const origin = (() => {
    try { return win.location.origin; } catch { return ''; }
  })();
  // The route key notes use too: pathname, plus the hash when it starts with "#/" (HashRouter).
  const getRoute = (): string => {
    try {
      return routeOf(win.location.href) || '/';
    } catch {
      return '/';
    }
  };
  const getPageUrl = (): string => {
    try {
      return stripUrlQueryAndHash(win.location.href);
    } catch {
      return 'http://localhost/';
    }
  };

  let currentRoute = getRoute();

  const fallbackTypeCache = new WeakMap<object, { name: string; file?: string }>();
  const getDetails = options.getFrameworkDetails
    ?? ((el: Element) => Promise.resolve(fallbackReactFiberDetails(el, fallbackTypeCache)));

  const liveIdMap = new WeakMap<Element, string>();
  let liveIdSeq = 0;
  const liveIdFor = (el: Element): string => {
    let id = liveIdMap.get(el);
    if (!id) {
      liveIdSeq += 1;
      id = `n${liveIdSeq}`;
      liveIdMap.set(el, id);
    }
    return id;
  };

  const tabId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;

  let currentBaseline: BlinkStoredBaseline | null = null;
  let serverBaselineAt: number | null = null;
  let editTrackingActive = false;
  let turnEnd = true;
  let gateStop = false;
  /** The newest edit records and the server's time when it sent them. */
  let records: readonly BlinkEditRecord[] = [];
  let serverNow = 0;
  /** An agent's turn is open: the baseline stays where it is. */
  let frozen = false;
  /** A file changed with no record: until this time, wait for one. */
  let holdUntil: number | null = null;
  let hotReloadDeadline: number | null = null;
  let previewedThrough: number | null = null;
  let stalledThrough: number | null = null;
  let reloadedDuringTurn = false;
  let reloadedSinceBaseline = false;
  let baselineLostInTurn = false;
  let resizedInTurnAt: number | null = null;
  let changedSinceBaseline = false;
  let changedSinceShadow = false;
  let baselinePerf = nowPerf();
  const updatedFilesSinceBaseline = new Map<string, number>();
  /** When the last hot update of a code file had loaded: its request may have started long before. */
  let lastCodeLoadedPerf = 0;
  /** The CSS text of each `style[data-vite-dev-id]` file when last counted (or at the baseline). */
  const styleTextByFile = new Map<string, string>();
  let pendingUnupdatedFiles: string[] = [];
  let unupdatedTurnThrough: number | null = null;
  /** The previous snapshot taken during a frozen turn, and what the records and disk said then. */
  let shadow: { seen: string; at: number; elements: BlinkElementState[] } | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const loadedModules = new Set<string>();
  let serverSupported = true;
  /** What `luci serve` says about the project alone, without what is on the page yet. */
  let projectSupported = false;
  let unsupportedInitialized = false;
  let unsupportedEditSeen = false;
  let unsupportedSincePerf = 0;
  let currentAnnotation: BlinkAnnotationContext | null = null;
  let stopped = false;
  let running = false;
  let rerunPending = false;
  let resetSeq = 0;
  let routeResetPending = false;
  /** The baseline came back from `sessionStorage` and nothing has been shown for it yet. */
  let restoredPending = false;
  let restoredSaved: SavedBlinkResult | null = null;
  let lastUserInputAt = 0;
  let lastFocusAt = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceStartAt: number | null = null;
  let sawStylesheetInBatch = false;
  let inSettleWindow = false;
  let styleMutatedDuringSettle = false;
  let styleAnimatedInSettle = new WeakSet<Element>();
  let runtimeStyleEls = new WeakSet<Element>();
  let animatedQuietElements = new WeakSet<Element>();
  /** Per element: the frame its current run of style changes began in, and when it last changed. */
  const styleRuns = new WeakMap<Element, { frame: number; at: number }>();
  let styleFrame = 0;
  let styleFramePending = false;
  /** Per element key: how many quiet refreshes in a row it changed (two in a row mark it as page activity). */
  let quietStreaks = new Map<string, number>();
  let seenInBeforeEls = new WeakSet<Element>();
  let beforeLockedKeyByEl = new WeakMap<Element, string>();
  const observedShadowRoots = new WeakSet<ShadowRoot>();
  /** Note selectors resolved to live DOM elements when saved or at baseline (source of truth stays note.selector). */
  let resolvedNoteEls = new Map<string, Element>();
  /** Resolved liveIds on the current in-memory before baseline; undefined when restored from sessionStorage after reload. */
  let currentBaselineNoteIds: string[] | undefined = undefined;

  const peerBaselines = new Map<string, { baselineAt: number; lastSeenAt: number }>();
  const byeTabIds = new Set<string>();

  let state: BlinkWatcherState = {
    classification: null,
    summary: null,
    peekStylesByKey: {},
    eligibleCount: 0,
    cap,
    storageBytes: 0,
    serverBaselineAt: null,
    editTrackingActive: false,
    supported: true,
    disconnected: false
  };

  const emitState = (next: BlinkWatcherState) => {
    state = next;
    if (!stopped) options.onUpdate(state);
  };

  // ---- Cross-tab oldestTabBaselineAt tracking -----------------------------------------------
  let channel: BroadcastChannel | null = null;
  const readStorageTabs = (): Record<string, { baselineAt: number; lastSeenAt: number }> => {
    try {
      const raw = win.localStorage?.getItem(BLINK_TAB_BASELINES_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };
  const writeStorageTab = (removeSelf = false) => {
    try {
      const map = readStorageTabs();
      const now = nowClock();
      for (const [id, entry] of Object.entries(map)) {
        if (!entry || now - entry.lastSeenAt > BLINK_TAB_STALE_MS) delete map[id];
      }
      if (removeSelf) {
        delete map[tabId];
      } else if (serverBaselineAt !== null) {
        map[tabId] = { baselineAt: serverBaselineAt, lastSeenAt: now };
      }
      win.localStorage?.setItem(BLINK_TAB_BASELINES_KEY, JSON.stringify(map));
    } catch {
      // ignore sandboxed storage
    }
  };
  /** When someone last kept the changes of this address (`?p=2` can show other ones than `?p=1`), in any tab: what a tab found before that is not news for agents. */
  const keptKey = () => `${BLINK_TAB_CHANNEL_NAME}.kept:${win.location.href}`;
  const wasKept = (summary: BlinkSummary): boolean => {
    try {
      return Date.parse(win.localStorage?.getItem(keptKey()) ?? '') >= Date.parse(summary.updatedAt);
    } catch {
      return false;
    }
  };
  // Another open tab of this page can show more: its result for the same edits is the one agents get to read
  const summaryTabs = openOtherTabs<BlinkSummary>(win, `${BLINK_TAB_CHANNEL_NAME}.summary`, page =>
    !stopped && state.summary && !state.preview && state.summary.pageUrl === page && !wasKept(state.summary) ? state.summary : null);
  const urgencyOf = (s: BlinkSummary) => (s.counts.sideEffects > 0 ? 2 : s.counts.notChecked > 0 ? 1 : 0);
  /** This page saved a result: "No visible change" is also what a page shows that saved none. */
  let summarySaved = false;
  const postSummary = async (summary: BlinkSummary): Promise<void> => {
    const askedInSeq = resetSeq;
    /** What another tab found for the same edits, when it is more urgent than this. */
    const findUrgent = async (): Promise<BlinkSummary | undefined> => {
      if (urgencyOf(summary) === 2) return undefined;
      const urgent = (await summaryTabs.ask(summary.pageUrl)).filter(s => urgencyOf(s) > urgencyOf(summary));
      if (urgent.length === 0) return undefined;
      const { records } = await options.bridge.getBlinkRecords();
      const lastEditAt = records.reduce((max, r) => (r.phase === 'post' && r.file && !isTextFileEdit(r) ? Math.max(max, r.serverAt) : max), 0);
      const current = urgent.filter(s => lastEditAt > 0 && Date.parse(s.updatedAt) >= lastEditAt);
      return current.sort((a, b) => urgencyOf(b) - urgencyOf(a) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    };
    const urgent = await findUrgent();
    // Someone kept the changes meanwhile: that is what was saved last
    if (stopped || askedInSeq !== resetSeq || (!urgent && wasKept(summary))) return;
    await options.bridge.postBlinkSummary(urgent ?? summary);
    if (!urgent && urgencyOf(summary) < 2) {
      // A tab that finished at the same moment had no result yet when this one asked, and this one saved over it
      void delayMs(500).then(async () => {
        const late = stopped || askedInSeq !== resetSeq || state.summary?.updatedAt !== summary.updatedAt ? undefined : await findUrgent();
        if (late && !stopped && askedInSeq === resetSeq) await options.bridge.postBlinkSummary(late);
      }).catch(() => undefined);
    }
    summarySaved = true;
  };
  const broadcastTab = (kind: 'heartbeat' | 'bye') => {
    if (!channel || serverBaselineAt === null) return;
    try {
      channel.postMessage({ kind, tabId, baselineAt: serverBaselineAt, at: nowClock() });
    } catch {
      // ignore closed channel
    }
  };
    if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(BLINK_TAB_CHANNEL_NAME);
      channel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { kind?: string; tabId?: string; baselineAt?: number; at?: number } | null;
        if (!msg || typeof msg.tabId !== 'string' || msg.tabId === tabId) return;
        if (msg.kind === 'bye') {
          peerBaselines.delete(msg.tabId);
          byeTabIds.add(msg.tabId);
        } else if (typeof msg.baselineAt === 'number') {
          byeTabIds.delete(msg.tabId);
          peerBaselines.set(msg.tabId, { baselineAt: msg.baselineAt, lastSeenAt: nowClock() });
        }
      };
    } catch {
      channel = null;
    }
  }
  const heartbeatInterval = setInterval(() => {
    if (stopped || serverBaselineAt === null) return;
    writeStorageTab(false);
    broadcastTab('heartbeat');
  }, BLINK_TAB_HEARTBEAT_MS);

  const getOldestTabBaselineAt = (selfAt: number): number => {
    const merged: Record<string, { baselineAt: number; lastSeenAt: number }> = {};
    for (const [id, entry] of Object.entries(readStorageTabs())) {
      if (!byeTabIds.has(id)) merged[id] = entry;
    }
    for (const [id, entry] of peerBaselines.entries()) {
      const cur = merged[id];
      if (!cur) {
        merged[id] = entry;
      } else {
        merged[id] = {
          baselineAt: Math.min(cur.baselineAt, entry.baselineAt),
          lastSeenAt: Math.max(cur.lastSeenAt, entry.lastSeenAt)
        };
      }
    }
    return computeOldestTabBaselineAt(merged, selfAt, nowClock());
  };

  // ---- sessionStorage persistence -----------------------------------------------------------
  const writePackedBaselineToStorage = (
    baseline: BlinkStoredBaseline,
    packed: { json: string; bytes: number; withinLimit: boolean }
  ): number => {
    try {
      if (packed.withinLimit) {
        win.sessionStorage?.setItem(storageKey, packed.json);
      } else {
        win.sessionStorage?.setItem(storageKey, JSON.stringify({
          v: 2,
          lost: true,
          route: baseline.route,
          serverBaselineAt: baseline.serverBaselineAt
        }));
      }
    } catch {
      try {
        win.sessionStorage?.setItem(storageKey, JSON.stringify({
          v: 2,
          lost: true,
          route: baseline.route,
          serverBaselineAt: baseline.serverBaselineAt
        }));
      } catch {
        // sessionStorage completely unavailable
      }
    }
    return packed.bytes;
  };

  const saveBaselineToStorageChunked = async (
    baseline: BlinkStoredBaseline,
    isStale: () => boolean,
    onCommitState?: () => void
  ): Promise<{ bytes: number; aborted: boolean }> => {
    markPerf('luci:blink:pack:start');
    try {
      const packed = await packRollingBaselineChunked(baseline, BLINK_STORAGE_MAX_BYTES, { chunkMs });
      if (isStale()) return { bytes: state.storageBytes, aborted: true };
      onCommitState?.();
      if (isStale()) return { bytes: state.storageBytes, aborted: true };
      const bytes = writePackedBaselineToStorage(baseline, packed);
      return { bytes, aborted: false };
    } finally {
      markPerf('luci:blink:pack:end');
      clearBlinkPerf(0);
    }
  };

  // ---- the last saved result and the reset log ----------------------------------------------
  const resultKey = `${storageKey}${BLINK_LAST_RESULT_KEY_SUFFIX}`;
  const lastResultMaxChars = options.lastResultMaxChars ?? BLINK_LAST_RESULT_MAX_CHARS;
  const log =(message: string) => {
    try { options.log?.(`Luci Blink: ${message}`); } catch { /* a broken log must not stop the watcher */ }
  };
  /** The panel went back to its starting state, and why. */
  const logReset = (reason: string) => log(`panel reset on ${currentRoute}: ${reason}`);
  const clearSavedResult = () => {
    try { win.sessionStorage?.removeItem(resultKey); } catch { /* sessionStorage unavailable */ }
  };
  /** Keep the result that is showing so a reload or a toolbar restart can show it again. */
  const rememberResult = (shown: BlinkWatcherState) => {
    const { classification, summary } = shown;
    // "No visible change" is what a fresh load shows anyway
    if (!classification || !summary || classification.status === 'no-change') {
      clearSavedResult();
      return;
    }
    const viewport = currentBaseline?.viewport ?? {
      width: win.innerWidth || 1280,
      height: win.innerHeight || 800
    };
    const build = (withPeeks: boolean): string => JSON.stringify({
      v: 1,
      route: currentRoute,
      pageUrl: getPageUrl(),
      viewport,
      classification,
      summary,
      peekStylesByKey: withPeeks ? shown.peekStylesByKey : {},
      ...(shown.preview ? { preview: true } : {})
    } satisfies SavedBlinkResult);
    let json = build(true);
    let peeksLeftOut = false;
    if (json.length > lastResultMaxChars) {
      json = build(false);
      peeksLeftOut = true;
    }
    try {
      if (json.length > lastResultMaxChars) {
        clearSavedResult();
        log(`the saved result is over ${lastResultMaxChars} characters even without its style peeks, so it was not saved`);
      } else {
        win.sessionStorage?.setItem(resultKey, json);
        if (peeksLeftOut) log(`the saved result is over ${lastResultMaxChars} characters, so its style peeks were left out`);
      }
    } catch {
      clearSavedResult();
      log('sessionStorage refused the saved result, so it was not saved');
    }
  };
  /** The saved result, only if it is for this page. */
  const readSavedResult = (): SavedBlinkResult | null => {
    let raw: string | null = null;
    try { raw = win.sessionStorage?.getItem(resultKey) ?? null; } catch { return null; }
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<SavedBlinkResult> | null;
      if (
        !parsed || parsed.v !== 1
        || parsed.route !== currentRoute
        || parsed.pageUrl !== getPageUrl()
        || !parsed.classification || typeof parsed.classification.status !== 'string'
        || !parsed.summary
      ) return null;
      const vp = parsed.viewport;
      const viewport = vp && typeof vp.width === 'number' && typeof vp.height === 'number'
        ? { width: vp.width, height: vp.height }
        : undefined;
      return {
        v: 1,
        route: parsed.route,
        pageUrl: parsed.pageUrl,
        ...(viewport ? { viewport } : {}),
        classification: parsed.classification,
        summary: parsed.summary,
        peekStylesByKey: parsed.peekStylesByKey ?? {},
        ...(parsed.preview === true ? { preview: true } : {})
      };
    } catch {
      return null;
    }
  };
  /** The result an edit-free compare keeps: the one showing, or the one saved before a reload. */
  const earlierResult = (): Pick<BlinkWatcherState, 'classification' | 'summary' | 'peekStylesByKey'> & { preview: boolean } => {
    const from = !state.classification && restoredPending && restoredSaved ? restoredSaved : state;
    return { classification: from.classification, summary: from.summary, peekStylesByKey: from.peekStylesByKey, preview: Boolean(from.preview) };
  };

  /** Count frames only while styles change: the next frame after a change gets a new number. */
  const countNextStyleFrame = () => {
    if (styleFramePending || typeof win.requestAnimationFrame !== 'function') return;
    styleFramePending = true;
    win.requestAnimationFrame(() => {
      styleFramePending = false;
      styleFrame += 1;
    });
  };

  /**
   * A style that changes in two or more frames, one of them while the page settles, is an animation.
   * One change is an edit, even with many records. Changes further apart than the debounce are separate.
   */
  const processStyleRecords = (records: readonly MutationRecord[]) => {
    if (stopped) return;
    for (const m of records) {
      if (isLuciOrPeekMutation(m)) continue;
      if (m.type === 'attributes' && m.attributeName === 'style' && m.target instanceof Element) {
        const now = nowPerf();
        const run = styleRuns.get(m.target);
        const sameRun = run !== undefined && now - run.at <= debounceMs;
        const frame = sameRun ? run.frame : styleFrame;
        styleRuns.set(m.target, { frame, at: now });
        countNextStyleFrame();
        if (!inSettleWindow) continue;
        styleMutatedDuringSettle = true;
        if (frame === styleFrame) continue;
        styleAnimatedInSettle.add(m.target);
        runtimeStyleEls.add(m.target);
        animatedQuietElements.add(m.target);
      }
    }
  };

  // Only aria-hidden skeletons count: they are the only ones the snapshot skips, so only they can make
  // loaded text look removed. A permanent placeholder marker on a visible element needs no wait.
  const hasVisibleSkeleton = (): boolean => {
    if (!doc.body) return false;
    const candidates = doc.body.querySelectorAll('*');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i]!;
      if (isLuciElement(el)) continue;
      if (!isAriaHiddenSkeleton(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
    return false;
  };

  const waitForPostReloadSkeletons = async (capMs = 2_000): Promise<void> => {
    if (options.skipSettleWait || stopped || !doc.body) return;
    if (!reloadedSinceBaseline && !reloadedDuringTurn) return;
    if (!hasVisibleSkeleton()) return;
    await new Promise<void>(resolve => {
      let settled = false;
      let mo: MutationObserver | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        mo?.disconnect();
        resolve();
      };
      const timer = setTimeout(finish, capMs);
      const check = () => {
        if (stopped || !hasVisibleSkeleton()) finish();
      };
      if (typeof win.MutationObserver === 'function') {
        mo = new win.MutationObserver(check);
        mo.observe(doc.body!, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'aria-hidden', 'aria-busy', 'style', 'hidden', 'data-skeleton', 'data-placeholder']
        });
      }
      check();
    });
    if (!stopped && typeof win.requestAnimationFrame === 'function') {
      await new Promise<void>(res => win.requestAnimationFrame(() => res()));
    }
  };

  // ---- Settle pipeline (plan §3.1 E) --------------------------------------------------------
  const waitForSettle = async (): Promise<void> => {
    if (options.skipSettleWait || stopped) return;
    if (doc.readyState !== 'complete') {
      await new Promise<void>(resolve => {
        const done = () => { win.removeEventListener('load', done); resolve(); };
        win.addEventListener('load', done, { once: true });
        setTimeout(done, 2000);
      });
    }
    if (stopped) return;

    styleObserver?.takeRecords();
    inSettleWindow = true;
    try {
      // 1. fonts.ready (400ms cap)
      if (doc.fonts?.ready) {
        await Promise.race([doc.fonts.ready.catch(() => undefined), delayMs(fontsCapMs)]);
      }
      if (stopped) return;

      // 2. Eager visible <img> elements (1200ms cap)
      const vh = win.innerHeight || 800;
      const vw = win.innerWidth || 1280;
      const eagerImgs = Array.from(doc.querySelectorAll('img')).filter(img => {
        if (img.loading === 'lazy' || img.complete) return false;
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      });
      if (eagerImgs.length > 0) {
        await Promise.race([
          Promise.all(eagerImgs.map(img => new Promise<void>(res => {
            if (img.complete) { res(); return; }
            img.addEventListener('load', () => res(), { once: true });
            img.addEventListener('error', () => res(), { once: true });
          }))),
          delayMs(imgCapMs)
        ]);
      }
      if (stopped) return;

      // 3. Short CSSTransition (<= 600ms)
      if (typeof doc.getAnimations === 'function') {
        const transitions = doc.getAnimations().filter(a => {
          const isTrans = 'transitionProperty' in a;
          if (!isTrans) return false;
          const timing = a.effect?.getComputedTiming?.();
          const end = typeof timing?.endTime === 'number' ? timing.endTime : 0;
          const cur = typeof a.currentTime === 'number' ? a.currentTime : 0;
          return end - cur <= transitionCapMs;
        });
        if (transitions.length > 0) {
          await Promise.race([
            Promise.all(transitions.map(a => a.finished.catch(() => undefined))),
            delayMs(transitionCapMs)
          ]);
        }
      }
      if (stopped) return;

      // Post-reload skeleton loaders are waited for once, in compareAgainstBaseline, right before the compare.

      // 4. 2-frame rAF (< 1px stability, 1800ms cap)
      if (typeof win.requestAnimationFrame === 'function') {
        const rafDeadline = nowPerf() + rafCapMs;
        const probeEl = doc.body?.firstElementChild ?? doc.body;
        let prevRect = probeEl?.getBoundingClientRect();
        let stableFrames = 0;
        while (!stopped && nowPerf() < rafDeadline && stableFrames < 2) {
          await new Promise<void>(res => win.requestAnimationFrame(() => res()));
          const curRect = probeEl?.getBoundingClientRect();
          if (prevRect && curRect
            && Math.abs(curRect.left - prevRect.left) < 1
            && Math.abs(curRect.top - prevRect.top) < 1
            && Math.abs(curRect.width - prevRect.width) < 1
            && Math.abs(curRect.height - prevRect.height) < 1) {
            stableFrames += 1;
          } else {
            stableFrames = 0;
          }
          prevRect = curRect;
        }
      }
      processStyleRecords(styleObserver?.takeRecords() ?? []);
      observer?.takeRecords();
    } finally {
      inSettleWindow = false;
    }
  };

  // ---- Chunked snapshot capture (<= 40ms chunks, rect reads batched before getComputedStyle) -
  const captureSnapshot = async (
    lockedKeys?: ReadonlySet<string>,
    lockedCoverage?: { checked: number; total: number; reason: BlinkCoverageReason }
  ): Promise<{
    baseline: BlinkStoredBaseline;
    eligibleCount: number;
    metrics: BlinkPerfMetrics;
    capturedEls: WeakSet<Element>;
    lockedKeyByEl: WeakMap<Element, string>;
    elByKey: Map<string, Element>;
  }> => {
    const startTotal = nowPerf();
    markPerf('luci:blink:start');
    let chunkCount = 0;
    let maxChunkMs = 0;
    const recordChunk = (t0: number) => {
      const dur = nowPerf() - t0;
      chunkCount += 1;
      if (dur > maxChunkMs) maxChunkMs = dur;
      markPerf(`luci:blink:chunk:${chunkCount}`);
    };
    const yieldChunk = async (chunkStartRef: { t: number }) => {
      if (nowPerf() - chunkStartRef.t >= chunkMs) {
        recordChunk(chunkStartRef.t);
        await delayMs(0);
        chunkStartRef.t = nowPerf();
      }
    };

    try {
      const vw = win.innerWidth || 1280;
      const vh = win.innerHeight || 800;
      const body = doc.body;
      const rawEls: Element[] = [];
      const shadowRoots: ShadowRoot[] = [];
      const observeShadowRoot = (sr: ShadowRoot) => {
        if (observedShadowRoots.has(sr)) return;
        observedShadowRoots.add(sr);
        if (styleObserver) {
          styleObserver.observe(sr, { subtree: true, attributes: true, attributeFilter: ['style'] });
        }
        if (observer) {
          observer.observe(sr, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeOldValue: true,
            characterData: true
          });
        }
      };
      const walkRoot = (rootNode: Node) => {
        const walker = doc.createTreeWalker(rootNode, NodeFilter.SHOW_ELEMENT);
        let node: Node | null = walker.nextNode();
        while (node) {
          const el = node as Element;
          if (!SKIP_ELEMENT_TAGS.has(el.tagName.toLowerCase()) && !isLuciElement(el)) {
            rawEls.push(el);
            const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
            if (sr && sr.mode === 'open') {
              shadowRoots.push(sr);
              observeShadowRoot(sr);
              walkRoot(sr);
            }
          }
          node = walker.nextNode();
        }
      };
      if (body) walkRoot(body);

      // Pass 1: Batch ALL getBoundingClientRect() reads BEFORE any getComputedStyle() call
      const chunkRef = { t: nowPerf() };
      const bodyRect = body ? body.getBoundingClientRect() : new DOMRect(0, 0, vw, vh);
      const rectMap = new Map<Element, DOMRect>();
      for (const el of rawEls) {
        await yieldChunk(chunkRef);
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rectMap.set(el, r);
        }
      }

      // Pass 2: Read getComputedStyle() in <= 40 ms chunks and filter eligible elements
      interface CandidateEntry {
        el: Element;
        rect: DOMRect;
        cs: CSSStyleDeclaration;
        domOrder: number;
        knownKey?: string;
      }
      const eligible: CandidateEntry[] = [];
      const capturedEls = new WeakSet<Element>();
      let domOrder = 0;
      for (const el of rawEls) {
        const rect = rectMap.get(el);
        if (!rect) continue;
        await yieldChunk(chunkRef);
        const cs = win.getComputedStyle(el);
        if (!isEligibleBlinkElement(el, doc, { cs, rect })) continue;
        capturedEls.add(el);
        eligible.push({ el, rect, cs, domOrder });
        domOrder += 1;
      }

      // Pass 3: Apply cap or locked before set
      let selectedCandidates: CandidateEntry[];
      let coverage: { checked: number; total: number; reason: BlinkCoverageReason } | undefined;
      if (lockedKeys && lockedKeys.size > 0) {
        coverage = lockedCoverage;
        selectedCandidates = [];
        for (const cand of eligible) {
          const knownKey = beforeLockedKeyByEl.get(cand.el);
          if (knownKey) {
            if (lockedKeys.has(knownKey)) {
              cand.knownKey = knownKey;
              selectedCandidates.push(cand);
            }
          } else if (!seenInBeforeEls.has(cand.el)) {
            // New or remounted element: Pass 5 will identify it and check lockedKeys
            selectedCandidates.push(cand);
          }
        }
      } else {
        const capped = selectCappedElements(eligible, { width: vw, height: vh }, cap);
        selectedCandidates = capped.selected;
        coverage = capped.coverage;
      }

      // Pass 4: Chunked cascade rule matching (restricted to selected/locked elements when capped)
      recordChunk(chunkRef.t);
      const cascadeState: CascadeState = { allReadable: true, order: 0, sheetRules: {}, collectPseudos: true };
      const selectedSet = new Set(selectedCandidates.map(c => c.el));
      const cascadeMatches = await matchRulesChunked(doc, cascadeState, {
        chunkMs,
        yieldFn: () => delayMs(0),
        ...((lockedKeys && lockedKeys.size > 0) || coverage ? { targetElements: selectedSet } : {})
      });
      for (const sr of shadowRoots) {
        const srMatches = await matchRulesChunked(sr, cascadeState, {
          chunkMs,
          yieldFn: () => delayMs(0),
          ...((lockedKeys && lockedKeys.size > 0) || coverage ? { targetElements: selectedSet } : {})
        });
        for (const [el, list] of srMatches) {
          const existing = cascadeMatches.get(el);
          if (existing) existing.push(...list);
          else cascadeMatches.set(el, list);
        }
      }
      chunkRef.t = nowPerf();

      const normalizedSheetRules: Record<string, string[]> = {};
      for (const [sheetId, rules] of Object.entries(cascadeState.sheetRules ?? {})) {
        const norm = normalizeBlinkSheetFile(sheetId, { origin, projectDir: options.projectDir }) || sheetId;
        const existing = normalizedSheetRules[norm] ?? [];
        existing.push(...rules);
        normalizedSheetRules[norm] = existing;
      }

      // Collect currently matching :hover/:focus/:focus-visible/:focus-within/:active rules
      const interactionPropsByEl = new Map<Element, Set<string>>();
      const collectInteractionPropsForTree = async (root: Document | ShadowRoot) => {
        const sheets: CSSStyleSheet[] = [
          ...Array.from(root.styleSheets ?? []),
          ...((root as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets ?? [])
        ];
        const walkRuleList = async (
          rules: CSSRuleList,
          parentSelector: string | null,
          parentParts: readonly string[] | null
        ) => {
          for (const rule of Array.from(rules)) {
            await yieldChunk(chunkRef);
            if (isStyleRule(rule)) {
              const fullParts = expandNestedSelectors(parentSelector, rule.selectorText ?? '');
              if (rule.style && rule.style.length > 0) {
                const matchingParts = fullParts.filter(p => INTERACTION_PSEUDO_RE.test(p));
                if (matchingParts.length > 0) {
                  const props = extractInteractionRuleProps(rule.style);
                  if (props.length > 0) {
                    recordInteractionElements(root, matchingParts, props, interactionPropsByEl);
                  }
                }
              }
              if (hasRules(rule)) {
                await walkRuleList(rule.cssRules, fullParts.join(', '), fullParts);
              }
            } else if (isNestedDeclarationsRule(rule)) {
              if (parentParts && rule.style && rule.style.length > 0) {
                const matchingParts = parentParts.filter(p => INTERACTION_PSEUDO_RE.test(p));
                if (matchingParts.length > 0) {
                  const props = extractInteractionRuleProps(rule.style);
                  if (props.length > 0) {
                    recordInteractionElements(root, matchingParts, props, interactionPropsByEl);
                  }
                }
              }
            } else if (isMediaRule(rule)) {
              let matches = false;
              try {
                matches = mediaMatches(win, rule.conditionText);
              } catch {
                matches = false;
              }
              if (matches) {
                await walkRuleList(rule.cssRules, parentSelector, parentParts);
              }
            } else if (isSupportsRule(rule)) {
              let supported = true;
              if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
                try {
                  supported = CSS.supports(rule.conditionText);
                } catch {
                  supported = false;
                }
              }
              if (supported) {
                await walkRuleList(rule.cssRules, parentSelector, parentParts);
              }
            } else if (hasRules(rule) && !isKeyframesRule(rule)) {
              await walkRuleList(rule.cssRules, parentSelector, parentParts);
            }
          }
        };
        for (const sheet of sheets) {
          if (sheet.disabled) continue;
          let cssRules: CSSRuleList;
          try {
            cssRules = sheet.cssRules;
          } catch {
            continue;
          }
          await walkRuleList(cssRules, null, null);
        }
      };
      await collectInteractionPropsForTree(doc);
      for (const sr of shadowRoots) {
        await collectInteractionPropsForTree(sr);
      }

      // Pass 5: Build BlinkElementState ONLY for selected/locked keys
      const keyByElement = new Map<Element, string>();
      const lockedKeyByEl = new WeakMap<Element, string>();
      const elByKey = new Map<string, Element>();
      const interactionPropsByKey = new Map<string, readonly string[]>();
      const shadowHostDetails = new Map<Element, BlinkFrameworkDetails>();
      const siblingCounts = new Map<string, number>();
      const cheapSelectorFor = createCheapSelectorBuilder(doc);
      const elements: BlinkElementState[] = [];
      const peekExtraByKey: Record<string, Record<string, string>> = {};
      const parentOfEl = (node: Element): Element | null => {
        if (node.parentElement) return node.parentElement;
        const r = node.getRootNode?.();
        return r && r !== doc && 'host' in r && r.host instanceof Element ? r.host : null;
      };

      for (const cand of selectedCandidates) {
        await yieldChunk(chunkRef);
        const { el, rect, cs } = cand;

        let parentEl: Element | null = parentOfEl(el);
        while (parentEl && parentEl !== body && !keyByElement.has(parentEl)) {
          parentEl = parentOfEl(parentEl);
        }
        const parentKey = parentEl && keyByElement.has(parentEl) ? keyByElement.get(parentEl)! : 'body';
        const parentRect = parentEl ? (rectMap.get(parentEl) ?? parentEl.getBoundingClientRect()) : bodyRect;
        const parentCs = parentEl ? win.getComputedStyle(parentEl) : null;
        const inFlexOrGrid = Boolean(parentCs && /^(?:inline-)?(?:flex|grid)$/i.test(parentCs.display));

        const rawDetails = await getDetails(el);
        if ((el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot?.mode === 'open') {
          shadowHostDetails.set(el, rawDetails);
        }
        let details = rawDetails;
        if (!details.source?.file && !(details.componentFiles?.length)) {
          let srRoot = el.getRootNode?.();
          while (srRoot && srRoot !== doc && 'host' in srRoot && srRoot.host instanceof Element) {
            const hd = shadowHostDetails.get(srRoot.host) ?? await getDetails(srRoot.host);
            if (hd.source?.file || hd.componentFiles?.length) {
              details = {
                ...rawDetails,
                ...(hd.source ? { source: hd.source } : {}),
                ...(hd.componentFiles ? { componentFiles: hd.componentFiles } : {})
              };
              break;
            }
            srRoot = srRoot.host.getRootNode?.();
          }
        }
        const nearestComp = details.components?.at(-1);
        const ownCompFiber = nearestComponentFiber(el);
        const parentCompFiber = el.parentElement ? nearestComponentFiber(el.parentElement) : null;
        const isComponentRoot = Boolean(
          ownCompFiber && (!parentCompFiber || ownCompFiber.fiber !== parentCompFiber.fiber)
        );
        const keyComponent = isComponentRoot && nearestComp ? nearestComp : el.tagName.toLowerCase();
        const reactKey = details.reactKey ?? (isComponentRoot ? ownCompFiber?.reactKey ?? null : null);
        const sourceFile = details.source?.file
          ? normalizeBlinkSheetFile(details.source.file, { origin, projectDir: options.projectDir })
          : null;
        const sourceLine = typeof details.source?.line === 'number' ? details.source.line : null;

        let structuralKey = cand.knownKey;
        let textFingerprint = '';
        if (!structuralKey) {
          const sibGroup = `${parentKey}\0${keyComponent}\0${reactKey ?? ''}\0${sourceFile ?? ''}`;
          const siblingIndex = siblingCounts.get(sibGroup) ?? 0;
          siblingCounts.set(sibGroup, siblingIndex + 1);

          const textContent = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          const idKey = buildElementIdentityKey({
            parentKey,
            component: keyComponent,
            reactKey,
            sourceFile,
            siblingIndex,
            textFingerprint: textContent,
            sourceLine
          });
          structuralKey = idKey.structuralKey;
          textFingerprint = idKey.textFingerprint;
        } else {
          textFingerprint = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
        }

        // Only for what can have a sibling of the same component: that comparison needs it
        const twin = (other: Element | null) => other?.tagName === el.tagName;
        let contentHash: string | undefined;
        if (isComponentRoot && (twin(el.previousElementSibling) || twin(el.nextElementSibling))) {
          const drawings = Array.from(el.querySelectorAll('svg'), svg => svg.innerHTML);
          if (textFingerprint.length >= 80 || drawings.length > 0) contentHash = hashElementContent(el.textContent ?? '', drawings);
        }

        keyByElement.set(el, structuralKey);

        if (lockedKeys && lockedKeys.size > 0 && !lockedKeys.has(structuralKey)) {
          continue;
        }

        lockedKeyByEl.set(el, structuralKey);
        elByKey.set(structuralKey, el);

        const { styles, peekExtra } = readElementComputedProps(cs);
        const elMatches: CascadeMatch[] = cascadeMatches.get(el) ?? [];
        const declared: Record<string, BlinkDeclaredProperty> = {};
        const hasInlineStyle = Boolean((el as HTMLElement).style && (el as HTMLElement).style.length > 0);
        const toBlinkDecl = (prop: string, res: ReturnType<typeof resolveAuthoredValue>): BlinkDeclaredProperty | null => {
          if (res.status === 'unreadable') return { value: '', unreadable: true };
          if (res.status !== 'declared') return null;
          const valProp = prop.startsWith('::') ? prop.slice(prop.indexOf('::', 2) + 2) : prop;
          return {
            value: compactBlinkStyleValue(valProp, res.value),
            ...(res.inline ? { inline: true } : {}),
            ...(res.differsFromParent ? { differsFromParent: true } : {}),
            ...(res.match
              ? {
                  rule: {
                    sheetFile: normalizeBlinkSheetFile(res.match.sheetId ?? '', { origin, projectDir: options.projectDir }) || res.match.sheetId || '',
                    ruleText: res.match.ruleText ?? ''
                  }
                }
              : {})
          };
        };

        if (elMatches.length > 0 || hasInlineStyle) {
          for (const prop of BLINK_TRACED_PROPS) {
            const res = resolveAuthoredValue(el, prop, elMatches, { allReadable: cascadeState.allReadable });
            const entry = toBlinkDecl(prop, res);
            if (entry) declared[prop] = entry;
          }
        } else if (!cascadeState.allReadable) {
          for (const prop of BLINK_TRACED_PROPS) {
            declared[prop] = { value: '', unreadable: true };
          }
        }
        const customProps = declaredCustomProperties(el, elMatches, { allReadable: cascadeState.allReadable });
        for (const [prop, res] of Object.entries(customProps)) {
          const entry = toBlinkDecl(prop, res);
          if (entry) declared[prop] = entry;
        }

        const untracedDeclared: Record<string, BlinkDeclaredProperty> = {};
        if (elMatches.length > 0 || hasInlineStyle) {
          const rawUntraced = collectUntracedProperties(el, elMatches, {
            skipProps: UNTRACED_ELEMENT_SKIP_PROPS,
            allReadable: cascadeState.allReadable
          });
          for (const [prop, res] of Object.entries(rawUntraced)) {
            const entry = toBlinkDecl(prop, res);
            if (entry) untracedDeclared[prop] = entry;
          }
        }
        const elPseudos = cascadeState.pseudoMatches?.get(el);
        if (elPseudos) {
          const elTag = el.tagName.toUpperCase();
          const elDisplay = (styles.display ?? '').toLowerCase();
          for (const [pseudoName, pMatches] of elPseudos) {
            if (pseudoName === '::marker' && !MARKER_HOST_TAGS.has(elTag) && !elDisplay.includes('list-item')) {
              continue;
            }
            const rawPseudo = collectUntracedProperties(null, pMatches, {
              skipProps: UNTRACED_PSEUDO_SKIP_PROPS,
              allReadable: cascadeState.allReadable,
              pseudoName
            });
            for (const [prop, res] of Object.entries(rawPseudo)) {
              const key = `${pseudoName}::${prop}`;
              const entry = toBlinkDecl(key, res);
              if (entry) untracedDeclared[key] = entry;
            }
          }
        }

        const matchedRules: BlinkRuleMatch[] = [];
        const seenRuleKey = new Set<string>();
        for (const m of elMatches) {
          const sheetFile = normalizeBlinkSheetFile(m.sheetId ?? '', { origin, projectDir: options.projectDir }) || m.sheetId || '';
          const ruleText = m.ruleText ?? '';
          const rk = `${sheetFile}\0${ruleText}`;
          if (!seenRuleKey.has(rk)) {
            seenRuleKey.add(rk);
            matchedRules.push({ sheetFile, ruleText });
          }
        }

        const ownerFiles = (details.componentFiles ?? (sourceFile ? [sourceFile] : []))
          .map(f => normalizeBlinkSheetFile(f, { origin, projectDir: options.projectDir }))
          .filter(Boolean);

        const attributes: Record<string, string> = {};
        for (const attr of Array.from(el.attributes)) {
          if (attr.name === 'class' || attr.name === 'style' || attr.name.startsWith('data-luci-')) continue;
          attributes[attr.name] = attr.value;
        }

        let hasActiveCssAnim = false;
        if (typeof el.getAnimations === 'function') {
          hasActiveCssAnim = el.getAnimations().some(a => !('transitionProperty' in a) && a.playState === 'running');
        }
        const isAnimatedQuiet =
          styleAnimatedInSettle.has(el)
          || hasActiveCssAnim;
        const hasRuntimeStyle = runtimeStyleEls.has(el);

        const interactionSet = new Set<string>(interactionPropsByEl.get(el) ?? []);
        const parentInteraction = parentEl ? interactionPropsByKey.get(parentKey) : undefined;
        if (parentInteraction) {
          for (const p of parentInteraction) {
            if (isInheritedInteractionProp(p)) interactionSet.add(p);
          }
        }
        const interactionProps = interactionSet.size > 0 ? [...interactionSet].sort() : undefined;
        if (interactionProps) interactionPropsByKey.set(structuralKey, interactionProps);

        const st: BlinkElementState = {
          liveId: liveIdFor(el),
          structuralKey,
          parentKey,
          name: readElementDisplayName(el, nearestComp, isComponentRoot),
          component: nearestComp ?? el.tagName.toLowerCase(),
          selector: cheapSelectorFor(el),
          sourceFile,
          sourceLine,
          ownerFiles,
          rect: {
            left: round1(rect.left - parentRect.left),
            top: round1(rect.top - parentRect.top),
            width: round1(rect.width),
            height: round1(rect.height)
          },
          ...(inFlexOrGrid ? { containerId: parentKey, inFlexOrGrid: true } : {}),
          domOrder: cand.domOrder,
          declared,
          ...(Object.keys(untracedDeclared).length > 0 ? { untracedDeclared } : {}),
          styles,
          classes: Array.from(el.classList),
          attributes,
          inlineStyle: el.getAttribute('style') ?? '',
          ...(hasRuntimeStyle ? { hasRuntimeStyleMutation: true } : {}),
          ownText: readOwnText(el),
          textFingerprint,
          ...(contentHash ? { contentHash } : {}),
          matchedRules,
          ...(isAnimatedQuiet ? { animatedQuiet: true } : {}),
          ...(interactionProps ? { interactionProps } : {})
        };
        elements.push(st);
        if (Object.keys(peekExtra).length > 0) {
          peekExtraByKey[structuralKey] = peekExtra;
        }
      }

      recordChunk(chunkRef.t);
      markPerf('luci:blink:end');
      const measured = measurePerf('luci:blink:check', 'luci:blink:start', 'luci:blink:end');
      const totalMs = Math.round((measured ?? (nowPerf() - startTotal)) * 10) / 10;

      options.onRead?.({ route: currentRoute, width: vw, elements }, lastEditOfClosedTurn);
      return {
        baseline: {
          version: 1,
          route: currentRoute,
          serverBaselineAt: serverBaselineAt ?? nowClock(),
          allReadable: cascadeState.allReadable,
          viewport: { width: vw, height: vh },
          ...(coverage ? { coverage } : {}),
          sheetRules: normalizedSheetRules,
          elements,
          peekExtra: peekExtraByKey
        },
        eligibleCount: eligible.length,
        metrics: {
          totalMs,
          maxChunkMs: Math.round(maxChunkMs * 10) / 10,
          chunkCount
        },
        capturedEls,
        lockedKeyByEl,
        elByKey
      };
    } finally {
      clearBlinkPerf(chunkCount);
    }
  };

  const attachComponentStylesheetsChunked = async (
    els: BlinkElementState[],
    singleSheets: readonly string[],
    singleSheetImporters?: Readonly<Record<string, string>>
  ): Promise<BlinkElementState[]> => {
    const maybeYield = createBlinkChunkYielder({ chunkMs });
    const singleSet = new Set(singleSheets.map(normalizeProjectPath));
    const sheetsByImporter = new Map<string, string[]>();
    if (singleSheetImporters) {
      for (const [rawSheet, rawImporter] of Object.entries(singleSheetImporters)) {
        const sheet = normalizeProjectPath(rawSheet);
        const importer = normalizeProjectPath(rawImporter);
        if (!sheet || !importer) continue;
        if (singleSet.size > 0 && !singleSet.has(sheet)) continue;
        const list = sheetsByImporter.get(importer) ?? [];
        list.push(sheet);
        sheetsByImporter.set(importer, list);
      }
    }
    const out: BlinkElementState[] = [];
    for (const el of els) {
      await maybeYield();
      const sheets = new Set<string>();
      const owners = new Set<string>(el.ownerFiles.map(normalizeProjectPath).filter(Boolean));
      if (el.sourceFile) owners.add(normalizeProjectPath(el.sourceFile));
      for (const owner of owners) {
        for (const sheet of sheetsByImporter.get(owner) ?? []) {
          sheets.add(sheet);
        }
      }
      out.push(sheets.size > 0 ? { ...el, componentStylesheets: [...sheets] } : el);
    }
    return out;
  };

  const getActiveAnnotations = async (): Promise<BlinkAnnotationContext | null> =>
    options.getAnnotations ? await options.getAnnotations() : currentAnnotation;

  const resolveNotesForBaseline = async (lockedKeys: WeakMap<Element, string>, hasLiveBaseline: boolean): Promise<void> => {
    const ann = await getActiveAnnotations();
    if (!ann || ann.annotatedSelectors.length === 0) {
      resolvedNoteEls.clear();
      currentBaselineNoteIds = hasLiveBaseline ? [] : undefined;
      return;
    }
    const nextMap = new Map<string, Element>();
    const ids: string[] = [];
    for (const sel of ann.annotatedSelectors) {
      const prev = resolvedNoteEls.get(sel);
      let raw: Element | null = prev && isElementConnected(prev, doc) ? prev : safeQueryDeep(doc, sel);
      if (!raw && prev) raw = safeQueryDeep(doc, sel);
      if (raw) nextMap.set(sel, raw);
      if (hasLiveBaseline) {
        const captured = raw ? climbToCapturedElement(raw, doc, c => lockedKeys.has(c)) : null;
        if (captured) ids.push(liveIdFor(captured));
      }
    }
    resolvedNoteEls = nextMap;
    currentBaselineNoteIds = hasLiveBaseline ? ids : undefined;
  };

  const syncAnnotations = async (): Promise<void> => {
    const ann = await getActiveAnnotations();
    if (!ann || ann.annotatedSelectors.length === 0) {
      resolvedNoteEls.clear();
      if (currentBaselineNoteIds !== undefined) currentBaselineNoteIds = [];
      return;
    }
    const hasLiveBaseline = currentBaselineNoteIds !== undefined;
    const nextMap = new Map<string, Element>();
    const ids: string[] = [];
    for (const sel of ann.annotatedSelectors) {
      const prev = resolvedNoteEls.get(sel);
      const raw = prev && isElementConnected(prev, doc) ? prev : safeQueryDeep(doc, sel);
      if (raw) nextMap.set(sel, raw);
      if (hasLiveBaseline) {
        const captured = raw ? climbToCapturedElement(raw, doc, c => beforeLockedKeyByEl.has(c)) : null;
        if (captured) ids.push(liveIdFor(captured));
      }
    }
    resolvedNoteEls = nextMap;
    if (hasLiveBaseline) currentBaselineNoteIds = ids;
  };

  const buildAnnotationInput = async (afterLockedKeys: WeakMap<Element, string>): Promise<BlinkAnnotationInput> => {
    const ann = await getActiveAnnotations();
    if (ann && ann.annotatedSelectors.length > 0) {
      const annotatedAfterIds: string[] = [];
      for (const sel of ann.annotatedSelectors) {
        const prev = resolvedNoteEls.get(sel);
        let target: Element | null = null;
        if (prev) {
          if (isElementConnected(prev, doc)) {
            target = prev;
          } else if (currentBaselineNoteIds === undefined) {
            target = safeQueryDeep(doc, sel);
          }
        } else {
          // Reload fallback: resolve saved selector on the live DOM
          target = safeQueryDeep(doc, sel);
        }
        const captured = target ? climbToCapturedElement(target, doc, c => afterLockedKeys.has(c)) : null;
        if (captured) {
          annotatedAfterIds.push(liveIdFor(captured));
        }
      }
      return {
        annotatedSelectors: ann.annotatedSelectors,
        annotatedName: ann.annotatedName,
        ...(currentBaselineNoteIds !== undefined ? { annotatedBeforeIds: currentBaselineNoteIds } : {}),
        annotatedAfterIds
      };
    }
    return {};
  };

  const emitUnsupportedState = (editSeen: boolean): BlinkWatcherState => {
    // The resource observer is buffered, so requests from before this page state don't count.
    if (!editSeen) {
      unsupportedSincePerf = nowPerf();
      if (state.classification || restoredPending) {
        logReset('the dev server or the page is not one Blink can check, so the page shows its usual state');
      }
    }
    restoredPending = false;
    restoredSaved = null;
    const classification = editSeen
      ? classifyBlinkCollateral({
          supportedDevServer: false,
          hooksInstalled: editTrackingActive,
          editedFiles: [],
          before: [],
          after: []
        })
      : null;
    const next: BlinkWatcherState = {
      classification,
      summary: null,
      peekStylesByKey: {},
      eligibleCount: 0,
      cap,
      storageBytes: 0,
      serverBaselineAt,
      editTrackingActive,
      supported: false,
      disconnected: false
    };
    emitState(next);
    return next;
  };

  const markUnsupportedHotReload = () => {
    if (stopped || serverSupported || !unsupportedInitialized || unsupportedEditSeen) return;
    unsupportedEditSeen = true;
    emitUnsupportedState(true);
  };

  /** The joined text of the file's `style[data-vite-dev-id]` tags, or null when it has none on the page. */
  const readStyleTagText = (norm: string): string | null => {
    let found = false;
    let text = '';
    for (const tag of Array.from(doc.querySelectorAll('style[data-vite-dev-id]'))) {
      const devId = tag.getAttribute('data-vite-dev-id')?.trim();
      if (!devId || normalizeBlinkSheetFile(devId, { origin, projectDir: options.projectDir }) !== norm) continue;
      found = true;
      text += `${tag.textContent ?? ''}\n`;
    }
    return found ? text : null;
  };

  const rememberStyleTexts = () => {
    styleTextByFile.clear();
    for (const tag of Array.from(doc.querySelectorAll('style[data-vite-dev-id]'))) {
      const devId = tag.getAttribute('data-vite-dev-id')?.trim();
      const norm = devId ? normalizeBlinkSheetFile(devId, { origin, projectDir: options.projectDir }) : '';
      if (norm && !styleTextByFile.has(norm)) styleTextByFile.set(norm, readStyleTagText(norm) ?? '');
    }
  };

  const markUpdatedFile = (raw: string, updatedAtPerf: number = nowPerf()) => {
    if (!raw) return;
    const norm = normalizeBlinkSheetFile(raw, { origin, projectDir: options.projectDir });
    if (!norm) return;
    // A stylesheet only updated the page when its CSS text changed (B-1): a `?t=` request or a
    // rewrite with the same text carries no edit.
    const styleText = readStyleTagText(norm);
    if (styleText !== null) {
      if (styleTextByFile.get(norm) === styleText) return;
      styleTextByFile.set(norm, styleText);
    }
    const prev = updatedFilesSinceBaseline.get(norm);
    if (prev === undefined || updatedAtPerf > prev) updatedFilesSinceBaseline.set(norm, updatedAtPerf);
    if (pendingUnupdatedFiles.includes(norm)) {
      // Only this file updated; compare again once none is left, or when the line names this file
      const namedInLine = pendingUnupdatedFiles[0] === norm;
      pendingUnupdatedFiles = pendingUnupdatedFiles.filter(f => f !== norm);
      if (pendingUnupdatedFiles.length === 0 || namedInLine) {
        unupdatedTurnThrough = null;
        previewedThrough = null;
        hotReloadDeadline = null;
        scheduleEvaluation();
      }
    } else if (hotReloadDeadline !== null) {
      scheduleEvaluation();
    }
  };

  const recordMutationFileUpdates = (m: MutationRecord) => {
    if (m.type === 'childList') {
      const targetEl = m.target instanceof Element ? m.target : m.target?.parentElement;
      if (targetEl && targetEl.tagName?.toUpperCase() === 'STYLE') {
        const devId = targetEl.getAttribute('data-vite-dev-id')?.trim();
        if (devId) markUpdatedFile(devId);
      }
      for (const added of Array.from(m.addedNodes ?? [])) {
        if (!(added instanceof Element)) continue;
        if (added.tagName?.toUpperCase() === 'STYLE') {
          const devId = added.getAttribute('data-vite-dev-id')?.trim();
          if (devId) markUpdatedFile(devId);
          continue;
        }
        const linkHref = stylesheetLinkHref(added);
        if (linkHref) markUpdatedFile(linkHref);
        if (typeof added.querySelectorAll === 'function') {
          for (const st of Array.from(added.querySelectorAll('style[data-vite-dev-id]'))) {
            const devId = st.getAttribute('data-vite-dev-id')?.trim();
            if (devId) markUpdatedFile(devId);
          }
          for (const lk of Array.from(added.querySelectorAll('link[rel~="stylesheet"][href]'))) {
            const href = lk.getAttribute('href')?.trim();
            if (href) markUpdatedFile(href);
          }
        }
      }
      return;
    }
    if (m.type === 'characterData') {
      const targetEl = m.target instanceof Element ? m.target : m.target?.parentElement;
      if (targetEl && targetEl.tagName?.toUpperCase() === 'STYLE') {
        const devId = targetEl.getAttribute('data-vite-dev-id')?.trim();
        if (devId) markUpdatedFile(devId);
      }
      return;
    }
    if (m.type === 'attributes' && m.attributeName === 'href') {
      const linkHref = stylesheetLinkHref(m.target);
      if (linkHref) markUpdatedFile(linkHref);
    }
  };

  const consumeResourceEntries = (entries: readonly { name?: string; startTime?: number; responseEnd?: number; initiatorType?: string }[]) => {
    if (stopped) return;
    let sawUnsupportedHotReload = false;
    for (const entry of entries) {
      const name = entry?.name?.trim();
      if (!name) continue;
      const initiator = typeof entry.initiatorType === 'string' ? entry.initiatorType.toLowerCase() : '';
      if (initiator !== 'fetch' && initiator !== 'xmlhttprequest') {
        const modulePath = blinkLoadedModulePath(name, origin);
        if (modulePath && loadedModules.size < LOADED_MODULE_CAP) loadedModules.add(modulePath);
      }
      if (
        serverSupported
        && !VITE_INTERNAL_URL_RE.test(name)
        && isSameOriginOrRelative(name, origin)
        && (typeof entry.startTime !== 'number' || entry.startTime >= baselinePerf)
        && HMR_TIMESTAMP_QUERY_RE.test(name)
      ) {
        markUpdatedFile(name, typeof entry.startTime === 'number' ? entry.startTime : nowPerf());
        if (!STYLESHEET_URL_RE.test(name)) lastCodeLoadedPerf = Math.max(lastCodeLoadedPerf, entry.responseEnd ?? 0);
      }
      if (
        !serverSupported
        && unsupportedInitialized
        && (typeof entry.startTime !== 'number' || entry.startTime >= unsupportedSincePerf)
        && isUnsupportedHotReloadResourceUrl(name, origin)
      ) {
        sawUnsupportedHotReload = true;
      }
    }
    if (sawUnsupportedHotReload) markUnsupportedHotReload();
  };

  let resourceObserver: PerformanceObserver | null = null;
  const PO = 'PerformanceObserver' in win
    ? (win as unknown as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver
    : (typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : undefined);
  if (PO) {
    try {
      resourceObserver = new PO(list => {
        consumeResourceEntries(list.getEntries() as { name?: string; startTime?: number; responseEnd?: number; initiatorType?: string }[]);
      });
      resourceObserver.observe({ type: 'resource', buffered: true });
    } catch {
      resourceObserver = null;
    }
  }

  const flushResourceObserver = () => {
    if (!resourceObserver || typeof resourceObserver.takeRecords !== 'function') return;
    consumeResourceEntries(resourceObserver.takeRecords() as { name?: string; startTime?: number; responseEnd?: number; initiatorType?: string }[]);
  };

  /** Class names each element got or lost in a quiet refresh: the page changes these by itself. */
  const quietClasses = new Map<string, Set<string>>();

  /** Count which elements changed in this quiet refresh; one that didn't starts again at zero. */
  const countQuietChangesChunked = async (before: BlinkElementState[], after: BlinkElementState[]) => {
    const maybeYield = createBlinkChunkYielder({ chunkMs });
    const match = await matchBaselineElementsChunked(before, after, { chunkMs });
    const next = new Map<string, number>();
    for (const { before: b, after: a } of match.matched) {
      await maybeYield();
      if (hasQuietElementChange(b, a)) next.set(a.structuralKey, (quietStreaks.get(a.structuralKey) ?? 0) + 1);
      const had = b.classes ?? [], has = a.classes ?? [];
      const changed = [...had.filter(c => !has.includes(c)), ...has.filter(c => !had.includes(c))];
      if (changed.length > 0) quietClasses.set(a.structuralKey, new Set([...(quietClasses.get(a.structuralKey) ?? []), ...changed]));
    }
    quietStreaks = next;
  };

  /** Elements that changed twice in a row are page activity (added or changed once isn't). */
  const markQuietStreaks = (elements: BlinkElementState[]) => {
    for (const el of elements) {
      if ((quietStreaks.get(el.structuralKey) ?? 0) >= 2) el.animatedQuiet = true;
    }
  };

  let lastSettleAnimatedEls = new WeakSet<Element>();
  const syncCaptureTracking = (
    snap: Awaited<ReturnType<typeof captureSnapshot>>,
    clearQuietAnimations: boolean
  ) => {
    seenInBeforeEls = snap.capturedEls;
    beforeLockedKeyByEl = snap.lockedKeyByEl;
    const nextAnimated = new WeakSet<Element>();
    for (const elState of snap.baseline.elements) {
      if (elState.animatedQuiet) {
        const domEl = snap.elByKey.get(elState.structuralKey);
        if (domEl) nextAnimated.add(domEl);
      }
    }
    animatedQuietElements = nextAnimated;
    lastSettleAnimatedEls = styleAnimatedInSettle;
    styleAnimatedInSettle = new WeakSet<Element>();
    runtimeStyleEls = new WeakSet<Element>();
    if (clearQuietAnimations) quietStreaks.clear();
  };

  const applyContext = (ctx: BlinkContextGetResponse) => {
    editTrackingActive = ctx.editTracking.active;
    turnEnd = ctx.editTracking.turnEnd ?? true;
    gateStop = ctx.editTracking.gateStop ?? false;
    projectSupported = ctx.supported;
  };

  /** An app may wait for something before its first render: the first look then found no React on the page yet. */
  const firstReactContent = (m: MutationRecord): boolean =>
    projectSupported
    && m.type === 'childList'
    && [...m.addedNodes].some(n => n instanceof Element && findReactFiber(n) !== null)
    && detectPageReactViteMarkers(doc).supported;

  /** Asked after a read: an edit the page showed then has its record by now. */
  const lastEditOfClosedTurn = async (): Promise<number | null> => {
    const now = await options.bridge.getBlinkRecords().catch(() => null);
    if (!now) return null;
    const { status } = readBlinkTurn({ records: now.records, serverNow: now.serverNow, baselineAt: 0, turnEnd, gateStop });
    if (status !== 'none' && status !== 'closed') return null;
    return now.records.reduce((max, r) => ((r.phase === 'post' && r.file) || isBlinkShellRecord(r) ? Math.max(max, r.serverAt) : max), 0);
  };

  const readTurn = (): BlinkTurn => currentBaseline
    ? readBlinkTurn({ records, serverNow, baselineAt: currentBaseline.serverBaselineAt, turnEnd, gateStop })
    : { status: 'none' };

  const hasPageUpdateSignal = (): boolean => Boolean(resourceObserver && detectPageReactViteMarkers(doc).hasVite);

  const buildUsedPageFiles = (): Set<string> => {
    const used = new Set<string>();
    for (const s of collectLoadedStylesheets(doc)) {
      const norm = normalizeBlinkSheetFile(s, { origin, projectDir: options.projectDir });
      if (norm) used.add(norm);
    }
    for (const m of loadedModules) {
      const norm = normalizeBlinkSheetFile(m, { origin, projectDir: options.projectDir });
      if (norm) used.add(norm);
    }
    return used;
  };

  const postFilesInTurn = (through: number): string[] => {
    const minAt = (currentBaseline?.serverBaselineAt ?? 0) - BLINK_GUARD_MARGIN_MS;
    const files = new Set<string>();
    for (const r of records) {
      if (r.phase === 'post' && r.file && r.serverAt >= minAt && r.serverAt <= through) {
        const norm = normalizeProjectPath(r.file);
        if (norm) files.add(norm);
      }
    }
    return [...files];
  };

  /**
   * The time for a new baseline: never earlier than the last one, and past an ended turn's records.
   * Just after a turn the server's clock is still within the margin of them; they aren't compared again.
   */
  const baselineTimeFrom = (at: number): number => {
    const turn = readTurn();
    const past = turn.status === 'closed' || turn.status === 'preview'
      ? turn.through + BLINK_GUARD_MARGIN_MS + 1
      : 0;
    const unupdatedPast = unupdatedTurnThrough !== null ? unupdatedTurnThrough + BLINK_GUARD_MARGIN_MS + 1 : 0;
    return Math.max(at, past, unupdatedPast, currentBaseline?.serverBaselineAt ?? 0);
  };

  const lockedKeysOf = (baseline: BlinkStoredBaseline): Set<string> | undefined =>
    baseline.coverage ? new Set(baseline.elements.map(e => e.structuralKey)) : undefined;

  /** The baseline was just taken again: no turn, hold or pending change is left. */
  const resetTurnState = (keepUpdatesSincePerf?: number) => {
    frozen = false;
    holdUntil = null;
    hotReloadDeadline = null;
    previewedThrough = null;
    stalledThrough = null;
    reloadedDuringTurn = false;
    reloadedSinceBaseline = false;
    baselineLostInTurn = false;
    resizedInTurnAt = null;
    changedSinceBaseline = false;
    changedSinceShadow = false;
    shadow = null;
    if (keepUpdatesSincePerf !== undefined) {
      baselinePerf = keepUpdatesSincePerf;
      for (const [file, at] of updatedFilesSinceBaseline.entries()) {
        if (at < keepUpdatesSincePerf) updatedFilesSinceBaseline.delete(file);
      }
    } else {
      baselinePerf = nowPerf();
      updatedFilesSinceBaseline.clear();
    }
    rememberStyleTexts();
    pendingUnupdatedFiles = [];
    unupdatedTurnThrough = null;
  };

  const freeze = () => {
    if (frozen) return;
    frozen = true;
    holdUntil = null;
    shadow = null;
  };

  const postContext = (
    elements: readonly BlinkElementState[],
    extra: Pick<BlinkContextPostRequest, 'mode' | 'until'>
  ): Promise<BlinkContextPostResponse> => {
    flushResourceObserver();
    const ownerFiles = new Set<string>();
    for (const el of elements) {
      for (const f of el.ownerFiles) ownerFiles.add(f);
    }
    const baselineAt = currentBaseline!.serverBaselineAt;
    return options.bridge.postBlinkContext({
      tabId,
      baselineAt,
      oldestTabBaselineAt: getOldestTabBaselineAt(baselineAt),
      loadedStylesheets: collectLoadedStylesheets(doc),
      loadedModules: [...loadedModules],
      ownerFiles: [...ownerFiles],
      ...extra
    });
  };

  /** Ask what the records and the disk say since the baseline, without comparing. */
  const checkQuiet = async (elements: readonly BlinkElementState[]): Promise<BlinkContextPostResponse | null> => {
    try {
      const check = await postContext(elements, { mode: 'quiet' });
      records = check.records ?? records;
      serverNow = check.serverNow ?? serverNow;
      editTrackingActive = check.editTrackingActive;
      return check;
    } catch {
      return null;
    }
  };

  const refreshRecords = async (): Promise<boolean> => {
    try {
      const res = await options.bridge.getBlinkRecords();
      records = res.records;
      serverNow = res.serverNow;
      return true;
    } catch {
      // The next check says whether `luci serve` is running
      return false;
    }
  };

  const willSkipCompareAtStop = (): boolean => {
    if (!baselineLostInTurn) return false;
    if (reloadedDuringTurn) return true;
    return resizedInTurnAt !== null && postFilesInTurn(resizedInTurnAt).length > 0;
  };

  /** Until when React may still draw the last hot update. A stylesheet shows as soon as it loaded. */
  const redrawUntil = (): number => {
    flushResourceObserver();
    const code = [...updatedFilesSinceBaseline].filter(([file]) => !STYLESHEET_URL_RE.test(file));
    return code.length === 0 ? 0 : Math.max(lastCodeLoadedPerf, ...code.map(([, at]) => at)) + BLINK_REDRAW_WAIT_MS;
  };

  /** While frozen: notice page activity without moving the baseline. */
  const refreshShadow = async (isStaleRun: () => boolean): Promise<void> => {
    if (!changedSinceShadow || !currentBaseline || willSkipCompareAtStop()) return;
    changedSinceShadow = false;
    const at = nowPerf();
    const snap = await captureSnapshot(lockedKeysOf(currentBaseline), currentBaseline.coverage);
    if (isStaleRun()) return;
    const check = await checkQuiet([...currentBaseline.elements, ...snap.baseline.elements]);
    if (isStaleRun() || !check) return;
    // Only two snapshots with no new record and no new file change between them count
    const seen = JSON.stringify([records.length, check.externalEditedFiles]);
    // A redraw between the two is the edit's, not the page's own
    if (shadow?.seen === seen && redrawUntil() <= shadow.at) {
      await countQuietChangesChunked(shadow.elements, snap.baseline.elements);
      if (isStaleRun()) return;
    }
    const baselineAnimatedKeys = new Set<string>();
    for (const el of currentBaseline.elements) {
      if (el.animatedQuiet) baselineAnimatedKeys.add(el.structuralKey);
    }
    for (const el of snap.baseline.elements) {
      if ((quietStreaks.get(el.structuralKey) ?? 0) >= 2 || baselineAnimatedKeys.has(el.structuralKey)) {
        const domEl = snap.elByKey.get(el.structuralKey);
        if (domEl) animatedQuietElements.add(domEl);
      }
    }
    shadow = { seen, at, elements: snap.baseline.elements };
  };

  /** A difference worth reporting: quiet animations don't count. */
  const pageDiffersChunked = async (before: BlinkElementState[], after: BlinkElementState[]): Promise<boolean> => {
    const maybeYield = createBlinkChunkYielder({ chunkMs });
    const match = await matchBaselineElementsChunked(before, after, { chunkMs });
    if (
      match.added.length > 0
      || match.removed.length > 0
      || match.ambiguousBefore.length > 0
      || match.ambiguousAfter.length > 0
    ) {
      return true;
    }
    for (const { before: b, after: a } of match.matched) {
      await maybeYield();
      if (!a.animatedQuiet && hasQuietElementChange(b, a)) return true;
    }
    return false;
  };

  /**
   * The page changed with no record, and the server couldn't check the files: say so once. The baseline
   * stays, so a failure that passes can't hide an edit.
   */
  const reportUncheckedChange = async (
    after: Awaited<ReturnType<typeof captureSnapshot>>,
    isStaleRun: () => boolean
  ): Promise<BlinkWatcherState> => {
    if (!currentBaseline) return state;
    await countQuietChangesChunked(currentBaseline.elements, after.baseline.elements);
    if (isStaleRun()) return state;
    markQuietStreaks(after.baseline.elements);
    if (
      state.classification?.summaryLine === BLINK_TEXT.guardError
      || !(await pageDiffersChunked(currentBaseline.elements, after.baseline.elements))
    ) return state;
    if (isStaleRun()) return state;
    const result = await classifyBlinkCollateralChunked({
      supportedDevServer: true,
      guardError: true,
      hooksInstalled: editTrackingActive,
      editedFiles: [],
      before: currentBaseline.elements,
      after: after.baseline.elements,
      ...(currentBaseline.coverage ? { coverage: currentBaseline.coverage } : {})
    }, { chunkMs });
    if (isStaleRun()) return state;
    const summary = buildBlinkSummaryPayload(result, getPageUrl());
    try {
      await postSummary(summary);
    } catch {
      // best-effort summary write
    }
    if (isStaleRun()) return state;
    const next: BlinkWatcherState = {
      ...state,
      classification: result,
      summary,
      peekStylesByKey: {},
      editTrackingActive,
      disconnected: false,
      preview: false
    };
    restoredPending = false;
    restoredSaved = null;
    emitState(next);
    rememberResult(next);
    return next;
  };

  const emitTurnNoticeState = (
    notice: { reloadedDuringTurn?: boolean; midTurnStopped?: boolean },
    elements: readonly BlinkElementState[],
    eligibleCount: number,
    storageBytes: number,
    coverage?: BlinkStoredBaseline['coverage'],
    metrics?: BlinkPerfMetrics
  ): BlinkWatcherState => {
    const result = classifyBlinkCollateral({
      supportedDevServer: true,
      ...notice,
      hooksInstalled: editTrackingActive,
      editedFiles: [],
      before: [],
      after: elements,
      ...(coverage ? { coverage } : {})
    });
    const summary = buildBlinkSummaryPayload(result, getPageUrl());
    const next: BlinkWatcherState = {
      classification: result,
      summary,
      peekStylesByKey: {},
      eligibleCount,
      cap,
      storageBytes,
      serverBaselineAt,
      editTrackingActive,
      supported: true,
      disconnected: false,
      ...(metrics ? { metrics } : {})
    };
    emitState(next);
    return next;
  };

  const emitReloadedDuringTurn = (
    elements: readonly BlinkElementState[],
    eligibleCount: number,
    storageBytes: number,
    coverage?: BlinkStoredBaseline['coverage'],
    metrics?: BlinkPerfMetrics
  ): BlinkWatcherState => emitTurnNoticeState(
    { reloadedDuringTurn: true },
    elements,
    eligibleCount,
    storageBytes,
    coverage,
    metrics
  );

  /**
   * A timer slower than the debounce looks like one edit in a single snapshot. The agent is done by now, so
   * an inline style property that changes again with no hot reload is the page's own animation. Only looked
   * at for elements about to be a Side effect because their markup changed like the noted one's.
   */
  type Markup = Pick<BlinkElementState, 'ownText' | 'classes' | 'attributes'>;
  const markupOf = (el: Element): Markup => ({
    ownText: readOwnText(el),
    classes: Array.from(el.classList),
    attributes: Object.fromEntries(Array.from(el.attributes, a => [a.name, a.value] as const)
      .filter(([name]) => name !== 'class' && name !== 'style' && !name.startsWith('data-luci-')))
  });
  /** What two states of an element don't share: its text, single classes, single attributes. */
  const changedMarkupParts = (a: Markup | undefined, b: Markup | undefined): string[] => {
    const partsOf = (m: Markup | undefined) => new Map([
      ['text', m?.ownText ?? ''],
      ...(m?.classes ?? []).map((name): [string, string] => [`class ${name}`, '']),
      ...Object.entries(m?.attributes ?? {}).map(([name, value]): [string, string] => [`attribute ${name}`, value])
    ]);
    const from = partsOf(a), to = partsOf(b);
    return [...new Set([...from.keys(), ...to.keys()])].filter(part => from.get(part) !== to.get(part));
  };
  /**
   * A carousel that numbers its slides (slide-1, slide-2) gives a card another number each time, so the one it
   * had before the turn may not come back while Luci looks. That one counts as moving when the page was seen to
   * change it before the turn, and another class of the same name is seen moving now.
   */
  const movesByItself = (key: string, part: string, moving: ReadonlySet<string>, is: Markup | undefined): boolean => {
    if (moving.has(part)) return true;
    const name = /^class (.*\d.*)$/.exec(part)?.[1];
    if (!name || is?.classes?.includes(name) || !quietClasses.get(key)?.has(name)) return false;
    const family = (text: string) => text.replace(/\d+/g, '#');
    return [...moving].some(m => family(m) === family(part));
  };
  /** The classes it lost since the compare looked at it: the turn is over, so they move by themselves. */
  const goneSince = (is: Markup | undefined, el: Element): Set<string> =>
    new Set((is?.classes ?? []).filter(name => !el.classList.contains(name)).map(name => `class ${name}`));
  const findAnimatedInlineProps = async (
    result: BlinkClassificationResult,
    before: readonly BlinkElementState[],
    after: readonly BlinkElementState[],
    elByKey: ReadonlyMap<string, Element>,
    snapPerf: number
  ): Promise<Pick<BlinkClassifyInput, 'animatedInlineProps' | 'animatedMarkupKeys'> | null> => {
    if (options.skipSettleWait || typeof MutationObserver === 'undefined') return null;
    const watched = result.sideEffects.flatMap(se => {
      const el = se.kind === 'markup' ? elByKey.get(se.structuralKey) : undefined;
      const stateIn = (list: readonly BlinkElementState[]) => list.find(s => s.structuralKey === se.structuralKey);
      const was = stateIn(before), is = stateIn(after);
      const last = is?.inlineStyle ?? '';
      const waiting = new Map(changedInlineStyleProps(was?.inlineStyle ?? '', last).map(prop => [prop, BLINK_STYLE_REPEATS]));
      return el && waiting.size > 0
        ? [{ el, key: se.structuralKey, last, waiting, animated: [] as string[], markup: markupOf(el), changed: changedMarkupParts(was, is), is, moving: goneSince(is, el) }]
        : [];
    });
    if (watched.length === 0) return null;

    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        mo.disconnect();
        resolve();
      };
      const look = () => {
        for (const w of watched) {
          const now = w.el.getAttribute('style') ?? '';
          if (now === w.last || w.el.hasAttribute(BLINK_PEEK_ATTR)) continue;
          for (const part of changedMarkupParts(w.markup, markupOf(w.el))) w.moving.add(part);
          for (const prop of changedInlineStyleProps(w.last, now)) {
            const left = w.waiting.get(prop);
            if (left === undefined) continue;
            clearTimeout(timer);
            timer = setTimeout(finish, BLINK_STYLE_REPEAT_CAP_MS);
            if (left > 1) { w.waiting.set(prop, left - 1); continue; }
            w.waiting.delete(prop);
            w.animated.push(prop);
          }
          w.last = now;
        }
        if (stopped || watched.every(w => w.waiting.size === 0)) finish();
      };
      let timer = setTimeout(finish, BLINK_STYLE_REPEAT_CAP_MS);
      const mo = new MutationObserver(look);
      for (const w of watched) mo.observe(w.el, { attributes: true, attributeFilter: ['style'] });
      look();
    });

    // A hot reload since the snapshot can change a style too: then nothing is proven
    flushResourceObserver();
    if ([...updatedFilesSinceBaseline.values()].some(at => at >= snapPerf)) return null;
    const animated = watched.filter(w => w.animated.length > 0);
    return animated.length > 0
      ? {
          animatedInlineProps: Object.fromEntries(animated.map(w => [w.key, w.animated])),
          // Left out as a whole only when all that changed on it moves by itself: an edit can change it too
          animatedMarkupKeys: animated
            .filter(w => w.moving.size > 0 && w.waiting.size === 0 && w.changed.every(part => movesByItself(w.key, part, w.moving, w.is)))
            .map(w => w.key)
        }
      : null;
  };

  /** The one compare: an ended turn, or a change on disk that no record explains. */
  const compareAgainstBaseline = async (turn: BlinkTurn, isStaleRun: () => boolean): Promise<BlinkWatcherState> => {
    if (!currentBaseline) return state;
    if (reloadedSinceBaseline || reloadedDuringTurn) {
      await waitForPostReloadSkeletons(2_000);
      if (isStaleRun()) return state;
    }
    // A picture taken before React drew the edit would lose it for good
    // ... but once the next turn starts, its edit must not get into this one's picture
    const nextTurnStarted = () => turn.status === 'closed' && records.some(r => (r.phase === 'pre' || r.phase === 'post') && r.serverAt > turn.through);
    while (!options.skipSettleWait && redrawUntil() > nowPerf() && !nextTurnStarted()) {
      await delayMs(Math.min(100, redrawUntil() - nowPerf()));
      if (isStaleRun()) return state;
      await refreshRecords();
      if (isStaleRun()) return state;
    }
    // The result's time: an edit made while this compare still runs is newer than it
    const readAt = new Date().toISOString();
    const afterSnapPerf = nowPerf();
    const afterSnap = await captureSnapshot(lockedKeysOf(currentBaseline), currentBaseline.coverage);
    if (isStaleRun()) return state;
    markQuietStreaks(afterSnap.baseline.elements);

    let postCtx: BlinkContextPostResponse;
    let nextGetCtx: BlinkContextGetResponse | null = null;
    const isPreview = turn.status === 'preview';
    try {
      postCtx = await postContext([...currentBaseline.elements, ...afterSnap.baseline.elements], {
        mode: 'compare',
        ...(turn.status === 'closed' || turn.status === 'preview' ? { until: turn.through } : {})
      });
      if (isStaleRun()) return state;
      nextGetCtx = await options.bridge.getBlinkContext().catch(() => null);
    } catch {
      if (isPreview && previewedThrough === turn.through) previewedThrough = null;
      if (isStaleRun()) return state;
      const next: BlinkWatcherState = {
        ...state,
        disconnected: true
      };
      emitState(next);
      return next;
    }
    if (isStaleRun()) return state;

    if (nextGetCtx) applyContext(nextGetCtx);
    editTrackingActive = postCtx.editTrackingActive;
    const lostTurnReload = baselineLostInTurn && reloadedDuringTurn;
    const lostTurnResize = baselineLostInTurn
      && !reloadedDuringTurn
      && resizedInTurnAt !== null
      && postFilesInTurn(resizedInTurnAt).length > 0;
    let result: BlinkClassificationResult;
    let peekStylesByKey: Record<string, Record<string, StyleChange>>;
    let keepEarlierResult = false;
    let unupdatedEditedFiles: string[] = [];
    let waitingForLateUpdate = false;
    let earlier = earlierResult();

    if (lostTurnReload || lostTurnResize) {
      markPerf('luci:blink:classify:start');
      try {
        result = await classifyBlinkCollateralChunked({
          supportedDevServer: true,
          ...(lostTurnReload ? { reloadedDuringTurn: true } : { windowResizedDuringTurn: true }),
          hooksInstalled: editTrackingActive,
          editedFiles: [],
          before: [],
          after: afterSnap.baseline.elements,
          ...(afterSnap.baseline.coverage ? { coverage: afterSnap.baseline.coverage } : {})
        }, { chunkMs });
      } finally {
        markPerf('luci:blink:classify:end');
        clearBlinkPerf(0);
      }
      if (isStaleRun()) return state;
      peekStylesByKey = {};
    } else {
      const beforeWithSheets = await attachComponentStylesheetsChunked(
        currentBaseline.elements,
        postCtx.singleComponentStylesheets,
        postCtx.singleComponentSheetImporters
      );
      if (isStaleRun()) return state;
      const afterWithSheets = await attachComponentStylesheetsChunked(
        afterSnap.baseline.elements,
        postCtx.singleComponentStylesheets,
        postCtx.singleComponentSheetImporters
      );
      if (isStaleRun()) return state;
      const annInput = await buildAnnotationInput(afterSnap.lockedKeyByEl);
      if (isStaleRun()) return state;

      await delayMs(0);
      if (isStaleRun()) return state;
      let maskedAfterEls: BlinkElementState[];
      let maskedAfterPeekExtra: Record<string, Record<string, string>> | undefined;
      markPerf('luci:blink:mask:start');
      try {
        const masked = await maskInteractionChangesChunked(
          beforeWithSheets,
          afterWithSheets,
          currentBaseline.peekExtra,
          afterSnap.baseline.peekExtra,
          { chunkMs }
        );
        maskedAfterEls = masked.afterEls;
        maskedAfterPeekExtra = masked.afterPeekExtra;
      } finally {
        markPerf('luci:blink:mask:end');
        clearBlinkPerf(0);
      }
      if (isStaleRun()) return state;

      // B5: check whether edited used files updated the page (for both closed and 120s preview).
      if (hasPageUpdateSignal() && !reloadedDuringTurn && !reloadedSinceBaseline && 'edited' in turn && turn.edited) {
        const usedPageFiles = buildUsedPageFiles();
        const seenUnupdated = new Set<string>();
        for (const rawFile of postCtx.editedFiles) {
          const norm = normalizeProjectPath(rawFile);
          if (norm && usedPageFiles.has(norm) && !updatedFilesSinceBaseline.has(norm) && !seenUnupdated.has(norm)) {
            seenUnupdated.add(norm);
            unupdatedEditedFiles.push(norm);
          }
        }
      }
      const unupdatedEditedFile = unupdatedEditedFiles[0];

      const classifyFields = blinkContextToClassifyFields(postCtx);
      // Only report "Luci didn't get your agent's edit list" when an actual page change occurred
      const hasPageDiff = classifyFields.missingAgentEditList
        ? await pageDiffersChunked(beforeWithSheets, maskedAfterEls)
        : false;
      if (isStaleRun()) return state;

      await delayMs(0);
      if (isStaleRun()) return state;
      const compareInput: BlinkClassifyInput = {
        supportedDevServer: true,
        ...classifyFields,
        ...(unupdatedEditedFile ? { unupdatedEditedFile } : {}),
        missingAgentEditList: Boolean(classifyFields.missingAgentEditList && hasPageDiff),
        ...annInput,
        ...(options.getUndoneChanges ? { undoneChanges: options.getUndoneChanges() } : {}),
        before: beforeWithSheets,
        after: maskedAfterEls,
        stylesheetRules: {
          before: currentBaseline.sheetRules,
          after: afterSnap.baseline.sheetRules
        },
        ...(currentBaseline.coverage ? { coverage: currentBaseline.coverage } : {})
      };
      const classifyCompare = async (input: BlinkClassifyInput): Promise<BlinkClassificationResult> => {
        markPerf('luci:blink:classify:start');
        try {
          return await classifyBlinkCollateralChunked(input, { chunkMs });
        } finally {
          markPerf('luci:blink:classify:end');
          clearBlinkPerf(0);
        }
      };
      result = await classifyCompare(compareInput);
      if (isStaleRun()) return state;
      const animatedInput = await findAnimatedInlineProps(
        result, beforeWithSheets, maskedAfterEls, afterSnap.elByKey, afterSnapPerf
      );
      if (isStaleRun()) return state;
      if (animatedInput) {
        result = await classifyCompare({ ...compareInput, ...animatedInput });
        if (isStaleRun()) return state;
      }

      waitingForLateUpdate = Boolean(
        unupdatedEditedFile
        && !classifyFields.guardError
        && (turn.status === 'closed' || turn.status === 'preview')
      );

      // A turn with only declined edits, or a saved file that shows nothing, leaves the result alone
      const hasEarlierResult = Boolean(earlier.classification && earlier.classification.status !== 'no-change');
      const hasNewEditRecord = postCtx.editedFiles.length > 0;
      const declined = turn.status === 'closed' && !turn.edited;
      keepEarlierResult = result.status === 'no-change' && !hasNewEditRecord && (hasEarlierResult || declined);
      if (keepEarlierResult) {
        peekStylesByKey = earlier.peekStylesByKey;
      } else {
        await delayMs(0);
        if (isStaleRun()) return state;
        markPerf('luci:blink:peek:start');
        try {
          peekStylesByKey = await buildPeekStylesMapChunked(
            result,
            beforeWithSheets,
            maskedAfterEls,
            currentBaseline.peekExtra,
            maskedAfterPeekExtra,
            { chunkMs }
          );
        } finally {
          markPerf('luci:blink:peek:end');
          clearBlinkPerf(0);
        }
        if (isStaleRun()) return state;
      }
    }

    const summary = keepEarlierResult ? earlier.summary : buildBlinkSummaryPayload(result, getPageUrl(), readAt);
    // Agents read this too: a result from the middle of a turn says so, and is saved again once the turn is over
    const notFinal = isPreview || waitingForLateUpdate;
    if (summary && (!keepEarlierResult || (earlier.preview && !notFinal))) {
      try {
        await postSummary({
          ...summary, ...(keepEarlierResult ? { updatedAt: readAt } : {}), ...(notFinal ? { preview: true } : {})
        });
      } catch {
        // best-effort summary write
      }
      if (isStaleRun()) return state;
    }

    let bytes = state.storageBytes;
    if (!isPreview && !waitingForLateUpdate) {
      // Advance the rolling baseline to the settled post-edit state
      let at = nextGetCtx ? nextGetCtx.serverBaselineAt : nowClock();
      if (turn.status === 'closed') {
        // Past this turn's records, but not past an edit already made for the next one
        at = Math.max(at, turn.through + BLINK_GUARD_MARGIN_MS + 1);
        const later = records.find(r => (r.phase === 'pre' || r.phase === 'post') && r.serverAt > turn.through);
        if (later) at = Math.min(at, later.serverAt + BLINK_GUARD_MARGIN_MS);
      }
      const nextBaseline: BlinkStoredBaseline = { ...afterSnap.baseline, serverBaselineAt: at };
      const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
        serverBaselineAt = at;
        currentBaseline = nextBaseline;
        resetTurnState(afterSnapPerf);
      });
      if (saved.aborted) return state;
      bytes = saved.bytes;
      writeStorageTab(false);
      broadcastTab('heartbeat');
      syncCaptureTracking(afterSnap, true);
    } else {
      await delayMs(0);
      if (isStaleRun()) return state;
      freeze();
      if (waitingForLateUpdate && (turn.status === 'closed' || turn.status === 'preview')) {
        if (unupdatedEditedFiles.some(f => updatedFilesSinceBaseline.has(f))) {
          pendingUnupdatedFiles = [];
          unupdatedTurnThrough = null;
          previewedThrough = null;
          hotReloadDeadline = null;
          scheduleEvaluation();
        } else {
          pendingUnupdatedFiles = unupdatedEditedFiles;
          unupdatedTurnThrough = turn.through;
        }
      }
    }

    const next: BlinkWatcherState = {
      classification: keepEarlierResult ? earlier.classification : result,
      summary,
      peekStylesByKey,
      eligibleCount: afterSnap.eligibleCount,
      cap,
      storageBytes: bytes,
      serverBaselineAt,
      editTrackingActive,
      supported: true,
      disconnected: false,
      // A finished result that a preview keeps on screen stays finished
      preview: isPreview && (!keepEarlierResult || earlier.preview),
      metrics: afterSnap.metrics
    };
    const restoredShown = keepEarlierResult && !state.classification && restoredPending;
    restoredPending = false;
    restoredSaved = null;
    emitState(next);
    // A kept result is already saved (again when it is no longer a preview); a restored one stays as it was
    if (!keepEarlierResult || (earlier.preview && !next.preview)) rememberResult(next);
    else if (restoredShown) log(`showing the result saved before the reload again on ${currentRoute}`);
    if (!isPreview && !waitingForLateUpdate) {
      await resolveNotesForBaseline(afterSnap.lockedKeyByEl, true);
      if (isStaleRun()) return state;
    }
    return next;
  };

  const checkTurn = async (turn: BlinkTurn, isStaleRun: () => boolean): Promise<BlinkWatcherState> => {
    options.onChecking?.(turn.status === 'preview' ? 'preview' : 'turn');
    try {
      return await compareAgainstBaseline(turn, isStaleRun);
    } finally {
      options.onChecking?.(null);
    }
  };

  /** Wait while the turn is open; once it has ended and the page has had time to show it, compare. */
  const followTurn = async (turn: BlinkTurn, isStaleRun: () => boolean): Promise<BlinkWatcherState> => {
    if (turn.status === 'open') {
      freeze();
      if (!willSkipCompareAtStop()) {
        await refreshShadow(isStaleRun);
      }
      if (isStaleRun() || !currentBaseline) return state;
      if (reloadedDuringTurn && state.classification?.summaryLine !== BLINK_TEXT.pageReloadedDuringTurn) {
        return emitReloadedDuringTurn(
          currentBaseline.elements,
          state.eligibleCount || currentBaseline.elements.length,
          state.storageBytes,
          currentBaseline.coverage
        );
      }
      return state;
    }
    if ((turn.status === 'closed' || turn.status === 'preview') && unupdatedTurnThrough === turn.through) {
      freeze();
      return state;
    }
    if (turn.status === 'stalled') {
      freeze();
      if (stalledThrough === turn.through) {
        return state;
      }
      stalledThrough = turn.through;
      if (isStaleRun() || !currentBaseline) return state;
      return emitTurnNoticeState(
        reloadedDuringTurn ? { reloadedDuringTurn: true } : { midTurnStopped: true },
        currentBaseline.elements,
        state.eligibleCount || currentBaseline.elements.length,
        state.storageBytes,
        currentBaseline.coverage
      );
    }
    if (turn.status === 'preview') {
      if (previewedThrough === turn.through) {
        freeze();
        return state;
      }
      previewedThrough = turn.through;
      freeze();
      return checkTurn(turn, isStaleRun);
    }
    if (turn.status === 'closed' && turn.edited) {
      let waitForUpdate = !changedSinceBaseline;
      if (hasPageUpdateSignal()) {
        if (reloadedDuringTurn || reloadedSinceBaseline) {
          waitForUpdate = false;
        } else {
          const usedPageFiles = buildUsedPageFiles();
          waitForUpdate = postFilesInTurn(turn.through).some(f => usedPageFiles.has(f) && !updatedFilesSinceBaseline.has(f));
        }
      }
      if (waitForUpdate) {
        hotReloadDeadline ??= nowClock() + hotReloadWaitMs;
        const remaining = hotReloadDeadline - nowClock();
        if (remaining > 0) {
          freeze();
          scheduleEvaluation(remaining);
          return state;
        }
      }
    }
    return checkTurn(turn, isStaleRun);
  };
  const evaluateCycle = async (opts: { force?: boolean } = {}): Promise<BlinkWatcherState> => {
    if (stopped) return state;
    if (!serverSupported && unsupportedInitialized) return state;
    if (running) {
      rerunPending = true;
      return state;
    }
    running = true;
    const myResetSeq = resetSeq;
    const myRoute = currentRoute;
    const isStaleRun = () => stopped || myResetSeq !== resetSeq || myRoute !== currentRoute;

    try {
      await waitForSettle();
      if (isStaleRun()) return state;

      // SPA route change: quietly start a new baseline with no message
      if (routeResetPending) {
        routeResetPending = false;
        sawStylesheetInBatch = false;
        styleMutatedDuringSettle = false;

        let ctx: BlinkContextGetResponse;
        try {
          ctx = await options.bridge.getBlinkContext();
        } catch {
          if (isStaleRun()) return state;
          logReset('luci serve could not be reached after the page moved to a new route');
          const next: BlinkWatcherState = {
            ...state,
            disconnected: true,
            classification: null,
            summary: null,
            peekStylesByKey: {}
          };
          emitState(next);
          return next;
        }
        if (isStaleRun()) return state;

        serverBaselineAt = baselineTimeFrom(ctx.serverBaselineAt);
        applyContext(ctx);
        serverSupported = ctx.supported && detectPageReactViteMarkers(doc).supported;
        if (!serverSupported) {
          unsupportedInitialized = true;
          unsupportedEditSeen = false;
          currentBaseline = null;
          return emitUnsupportedState(false);
        }
        unsupportedInitialized = false;
        unsupportedEditSeen = false;

        const snap = await captureSnapshot();
        if (isStaleRun()) return state;

        const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt };
        const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
          currentBaseline = nextBaseline;
          resetTurnState();
        });
        if (saved.aborted) return state;
        const bytes = saved.bytes;
        writeStorageTab(false);
        broadcastTab('heartbeat');
        syncCaptureTracking(snap, true);
        await resolveNotesForBaseline(snap.lockedKeyByEl, true);
        if (isStaleRun()) return state;

        const next: BlinkWatcherState = {
          classification: null,
          summary: null,
          peekStylesByKey: {},
          eligibleCount: snap.eligibleCount,
          cap,
          storageBytes: bytes,
          serverBaselineAt,
          editTrackingActive,
          supported: true,
          disconnected: false,
          metrics: snap.metrics
        };
        emitState(next);
        return next;
      }

      // Initial baseline check if we have not established one yet
      if (!currentBaseline) {
        let ctx: BlinkContextGetResponse;
        try {
          ctx = await options.bridge.getBlinkContext();
        } catch {
          if (isStaleRun()) return state;
          logReset('luci serve could not be reached when the watcher started');
          const next: BlinkWatcherState = {
            ...state,
            disconnected: true,
            classification: null,
            summary: null
          };
          emitState(next);
          return next;
        }
        if (isStaleRun()) return state;

        serverBaselineAt = ctx.serverBaselineAt;
        applyContext(ctx);
        const pageMarkers = detectPageReactViteMarkers(doc);
        serverSupported = ctx.supported && pageMarkers.supported;

        if (!serverSupported) {
          unsupportedInitialized = true;
          unsupportedEditSeen = false;
          sawStylesheetInBatch = false;
          styleMutatedDuringSettle = false;
          return emitUnsupportedState(false);
        }
        unsupportedInitialized = false;
        unsupportedEditSeen = false;
        writeStorageTab(false);
        broadcastTab('heartbeat');

        let storedRaw: string | null = null;
        let storageError = false;
        try {
          storedRaw = win.sessionStorage?.getItem(storageKey) ?? null;
        } catch {
          storageError = true;
        }
        const unpacked = storedRaw ? unpackRollingBaseline(storedRaw, currentRoute) : null;
        const perfObj = (win as { performance?: { getEntriesByType?: (t: string) => unknown[] } }).performance
          ?? (typeof performance !== 'undefined' ? performance : undefined);
        const navEntry = perfObj && typeof perfObj.getEntriesByType === 'function'
          ? (perfObj.getEntriesByType('navigation')[0] as { type?: string } | undefined)
          : undefined;
        const isReload = navEntry?.type === 'reload';

        if (isReload || Boolean(unpacked)) {
          await refreshRecords();
          if (isStaleRun()) return state;
        }

        const unpackedLost = Boolean(unpacked && 'lost' in unpacked && unpacked.lost);
        const unpackedSurvived = unpacked && !('lost' in unpacked) ? unpacked : null;
        const candidateBaselineAt = unpacked ? unpacked.serverBaselineAt : null;
        const candidateTurn = candidateBaselineAt !== null
          ? readBlinkTurn({ records, serverNow, baselineAt: candidateBaselineAt, turnEnd, gateStop })
          : null;
        let openTurnBaselineAt: number | null = null;
        let staleTurnPastAt = 0;
        if (candidateBaselineAt !== null) {
          if (candidateTurn && (candidateTurn.status === 'open' || candidateTurn.status === 'preview' || candidateTurn.status === 'stalled')) {
            openTurnBaselineAt = candidateBaselineAt;
          }
        } else if (isReload) {
          const foundBaselineAt = findOpenTurnBaselineAt({ records, serverNow, turnEnd, gateStop });
          if (foundBaselineAt !== null) {
            const foundTurn = readBlinkTurn({ records, serverNow, baselineAt: foundBaselineAt, turnEnd, gateStop });
            if (foundTurn.status === 'open') {
              openTurnBaselineAt = foundBaselineAt;
            } else if (foundTurn.status === 'preview' || foundTurn.status === 'stalled') {
              staleTurnPastAt = foundTurn.through + BLINK_GUARD_MARGIN_MS + 1;
            }
          }
        }
        const turnClosedAfterLostInTurn = Boolean(
          unpackedSurvived?.lostInTurn
          && candidateTurn?.status === 'closed'
          && candidateTurn.edited
        );

        if (openTurnBaselineAt !== null && (unpackedLost || storageError || !unpacked || Boolean(unpackedSurvived?.lostInTurn))) {
          const snap = await captureSnapshot();
          if (isStaleRun()) return state;
          const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt: openTurnBaselineAt, lostInTurn: true };
          const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
            clearSavedResult();
            restoredPending = false;
            restoredSaved = null;
            resetTurnState();
            serverBaselineAt = openTurnBaselineAt;
            currentBaseline = nextBaseline;
            frozen = true;
            reloadedDuringTurn = true;
            baselineLostInTurn = true;
            changedSinceBaseline = true;
          });
          if (saved.aborted) return state;
          const bytes = saved.bytes;
          writeStorageTab(false);
          broadcastTab('heartbeat');
          syncCaptureTracking(snap, true);
          await resolveNotesForBaseline(snap.lockedKeyByEl, true);
          if (isStaleRun()) return state;
          return emitReloadedDuringTurn(
            snap.baseline.elements,
            snap.eligibleCount,
            bytes,
            snap.baseline.coverage,
            snap.metrics
          );
        }

        if (unpackedLost || (storageError && isReload)) {
          const snap = await captureSnapshot();
          if (isStaleRun()) return state;
          const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt: ctx.serverBaselineAt };
          const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
            clearSavedResult();
            logReset(
              storageError
                ? 'the page reloaded and sessionStorage could not be read, so there is no baseline to compare with'
                : 'the page reloaded and the saved baseline was too large or could not be saved, so there is no baseline to compare with'
            );
            currentBaseline = nextBaseline;
            resetTurnState();
          });
          if (saved.aborted) return state;
          const bytes = saved.bytes;
          syncCaptureTracking(snap, true);
          await resolveNotesForBaseline(snap.lockedKeyByEl, true);
          if (isStaleRun()) return state;

          const result = await classifyBlinkCollateralChunked({
            supportedDevServer: true,
            baselineLostOnReload: true,
            hooksInstalled: editTrackingActive,
            editedFiles: [],
            before: [],
            after: snap.baseline.elements,
            ...(snap.baseline.coverage ? { coverage: snap.baseline.coverage } : {})
          }, { chunkMs });
          if (isStaleRun()) return state;
          const summary = buildBlinkSummaryPayload(result, getPageUrl());
          try { await postSummary(summary); } catch { /* best-effort */ }
          if (isStaleRun()) return state;
          const next: BlinkWatcherState = {
            classification: result,
            summary,
            peekStylesByKey: {},
            eligibleCount: snap.eligibleCount,
            cap,
            storageBytes: bytes,
            serverBaselineAt,
            editTrackingActive,
            supported: true,
            disconnected: false,
            metrics: snap.metrics
          };
          emitState(next);
          return next;
        }

        if (unpackedSurvived) {
          // Reloaded: keep the stored baseline; the records and the disk say what to do with it
          currentBaseline = unpackedSurvived;
          serverBaselineAt = unpackedSurvived.serverBaselineAt;
          quietStreaks.clear();
          for (const el of unpackedSurvived.elements) {
            if (el.animatedQuiet) quietStreaks.set(el.structuralKey, 2);
          }
          // Reloaded baseline has no in-memory DOM references; fall back to note selectors until refreshed
          resolvedNoteEls.clear();
          currentBaselineNoteIds = undefined;
          // The reload already shows any edit, so nothing more to wait for
          changedSinceBaseline = true;
          reloadedSinceBaseline = true;
          baselinePerf = nowPerf();
          updatedFilesSinceBaseline.clear();
          pendingUnupdatedFiles = [];
          unupdatedTurnThrough = null;
          writeStorageTab(false);
          broadcastTab('heartbeat');
          if (openTurnBaselineAt !== null || turnClosedAfterLostInTurn) {
            reloadedDuringTurn = true;
            if (turnClosedAfterLostInTurn) baselineLostInTurn = true;
            frozen = true;
            restoredPending = false;
            restoredSaved = null;
            clearSavedResult();
          } else {
            restoredPending = true;
            restoredSaved = readSavedResult();
          }
        } else {
          // Fresh baseline settle
          const snap = await captureSnapshot();
          if (isStaleRun()) return state;
          const freshBaselineAt = Math.max(ctx.serverBaselineAt, staleTurnPastAt);
          const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt: freshBaselineAt };
          const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
            clearSavedResult();
            logReset(
              !storedRaw
                ? 'no saved baseline in this tab (a new tab, or the first load), so it starts fresh'
                : 'the saved baseline was for another page or could not be read, so it starts fresh'
            );
            serverBaselineAt = freshBaselineAt;
            currentBaseline = nextBaseline;
            resetTurnState();
          });
          if (saved.aborted) return state;
          const bytes = saved.bytes;
          syncCaptureTracking(snap, true);
          await resolveNotesForBaseline(snap.lockedKeyByEl, true);
          if (isStaleRun()) return state;

          const result = await classifyBlinkCollateralChunked({
            supportedDevServer: true,
            hooksInstalled: editTrackingActive,
            editedFiles: [],
            before: currentBaseline!.elements,
            after: currentBaseline!.elements,
            stylesheetRules: { before: currentBaseline!.sheetRules, after: currentBaseline!.sheetRules },
            ...(currentBaseline!.coverage ? { coverage: currentBaseline!.coverage } : {})
          }, { chunkMs });
          if (isStaleRun()) return state;
          const summary = buildBlinkSummaryPayload(result, getPageUrl());
          const next: BlinkWatcherState = {
            classification: result,
            summary,
            peekStylesByKey: {},
            eligibleCount: snap.eligibleCount,
            cap,
            storageBytes: bytes,
            serverBaselineAt,
            editTrackingActive,
            supported: true,
            disconnected: false,
            metrics: snap.metrics
          };
          emitState(next);
          return next;
        }
      }

      if (!serverSupported || !currentBaseline) {
        return state;
      }

      flushResourceObserver();
      // A turn or a hold is open: decide from the newest records, not the last poll's
      if (frozen || holdUntil !== null) {
        await refreshRecords();
        if (isStaleRun() || !currentBaseline) return state;
      }
      if (previewedThrough !== null && records.some(r => r.serverAt > previewedThrough!)) {
        previewedThrough = null;
      }
      if (stalledThrough !== null && records.some(r => r.serverAt > stalledThrough!)) {
        stalledThrough = null;
      }
      if (unupdatedTurnThrough !== null && records.some(r => r.serverAt > unupdatedTurnThrough!)) {
        unupdatedTurnThrough = null;
        pendingUnupdatedFiles = [];
        hotReloadDeadline = null;
      }
      const turn = readTurn();

      // Check viewport resize & stay-quiet filters
      const vw = win.innerWidth || 1280;
      const vh = win.innerHeight || 800;
      const nowMs = nowClock();
      const filterDecision = evaluateSettleFilter({
        inEditTurn: Boolean(opts.force) || turn.status !== 'none' || holdUntil !== null,
        lastUserInputAt,
        now: nowMs,
        inputGuardMs,
        styleMutatedDuringSettle,
        hasActiveCssAnimation: hasRunningCssAnimation(doc),
        viewportBefore: currentBaseline.viewport,
        viewportAfter: { width: vw, height: vh }
      });
      sawStylesheetInBatch = false;
      styleMutatedDuringSettle = false;

      if (filterDecision.action === 'reset-quiet') {
        const snap = await captureSnapshot();
        if (isStaleRun()) return state;
        let ctx: BlinkContextGetResponse;
        try {
          ctx = await options.bridge.getBlinkContext();
          if (isStaleRun()) return state;
          applyContext(ctx);
          serverSupported = ctx.supported && detectPageReactViteMarkers(doc).supported;
        } catch {
          if (isStaleRun()) return state;
          emitState({ ...state, disconnected: true });
          return state;
        }
        if (!serverSupported) {
          unsupportedInitialized = true;
          unsupportedEditSeen = false;
          currentBaseline = null;
          return emitUnsupportedState(false);
        }
        await delayMs(0);
        if (isStaleRun()) return state;

        const inOpenTurn = turn.status === 'open' || turn.status === 'preview' || turn.status === 'stalled' || (turn.status === 'closed' && reloadedDuringTurn);
        if (inOpenTurn) {
          const turnStartAt = currentBaseline.serverBaselineAt;
          const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt: turnStartAt, lostInTurn: true };
          const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
            serverBaselineAt = turnStartAt;
            baselineLostInTurn = true;
            resizedInTurnAt = ctx.serverBaselineAt;
            frozen = true;
            shadow = null;
            currentBaseline = nextBaseline;
          });
          if (saved.aborted) return state;
          const bytes = saved.bytes;
          writeStorageTab(false);
          broadcastTab('heartbeat');
          syncCaptureTracking(snap, false);
          await resolveNotesForBaseline(snap.lockedKeyByEl, true);
          if (isStaleRun()) return state;
          if (restoredPending) {
            restoredPending = false;
            restoredSaved = null;
            clearSavedResult();
          }
          if (turn.status === 'closed') {
            return await followTurn(turn, isStaleRun);
          }
          if (reloadedDuringTurn) {
            return emitReloadedDuringTurn(
              snap.baseline.elements,
              snap.eligibleCount,
              bytes,
              snap.baseline.coverage,
              snap.metrics
            );
          }
          const next: BlinkWatcherState = {
            ...state,
            eligibleCount: snap.eligibleCount,
            storageBytes: bytes,
            serverBaselineAt,
            editTrackingActive,
            supported: true,
            disconnected: false,
            metrics: snap.metrics
          };
          emitState(next);
          return next;
        }

        const nextAt = baselineTimeFrom(ctx.serverBaselineAt);
        const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt: nextAt ?? nowClock() };
        const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
          serverBaselineAt = nextAt;
          currentBaseline = nextBaseline;
          resetTurnState();
        });
        if (saved.aborted) return state;
        const bytes = saved.bytes;
        writeStorageTab(false);
        broadcastTab('heartbeat');
        syncCaptureTracking(snap, false);
        await resolveNotesForBaseline(snap.lockedKeyByEl, true);
        if (isStaleRun()) return state;
        if (restoredPending) {
          restoredPending = false;
          restoredSaved = null;
          clearSavedResult();
          logReset('the window size changed after the reload, so the saved result is not shown again');
        }
        const next: BlinkWatcherState = {
          ...state,
          eligibleCount: snap.eligibleCount,
          storageBytes: bytes,
          serverBaselineAt,
          editTrackingActive,
          supported: true,
          disconnected: false,
          preview: false,
          metrics: snap.metrics
        };
        emitState(next);
        return next;
      }

      if (
        restoredPending
        && restoredSaved?.viewport
        && (
          Math.abs(vw - restoredSaved.viewport.width) >= BLINK_VIEWPORT_RESET_PX
          || Math.abs(vh - restoredSaved.viewport.height) >= BLINK_VIEWPORT_RESET_PX
        )
      ) {
        restoredSaved = null;
        clearSavedResult();
        if (turn.status === 'none') {
          restoredPending = false;
          logReset('the window size changed after the reload, so the saved result is not shown again');
        }
      }

      if (opts.force) return await compareAgainstBaseline(turn, isStaleRun);
      if (turn.status !== 'none') return await followTurn(turn, isStaleRun);

      if (holdUntil !== null) {
        const remainingMs = holdUntil - nowClock();
        if (remainingMs > 0) {
          scheduleEvaluation(remainingMs);
          return state;
        }
        // No record came: the file was changed outside the agent
        return await compareAgainstBaseline(turn, isStaleRun);
      }

      // Page activity: refresh the baseline quietly, keep the result and blink.json
      if (filterDecision.reason === 'user-input-guard') {
        const remainingMs = Math.max(20, inputGuardMs - (nowMs - lastUserInputAt) + 10);
        scheduleEvaluation(remainingMs);
        return state;
      }
      const quietSnapPerf = nowPerf();
      const quietSnap = await captureSnapshot(lockedKeysOf(currentBaseline), currentBaseline.coverage);
      if (isStaleRun()) return state;

      // Asked after the snapshot: an edit it could contain has its record or its file change by now
      const check = await checkQuiet([...currentBaseline.elements, ...quietSnap.baseline.elements]);
      if (isStaleRun()) return state;
      if (!check) {
        emitState({ ...state, disconnected: true });
        return state;
      }
      const lateTurn = readTurn();
      if (lateTurn.status !== 'none') return await followTurn(lateTurn, isStaleRun);
      if (check.externalEditedFiles.length > 0) {
        holdUntil = nowClock() + diskHoldMs;
        scheduleEvaluation(diskHoldMs);
        return state;
      }

      if (check.guardError) return await reportUncheckedChange(quietSnap, isStaleRun);

      await countQuietChangesChunked(currentBaseline.elements, quietSnap.baseline.elements);
      if (isStaleRun()) return state;
      markQuietStreaks(quietSnap.baseline.elements);

      const nextAt = baselineTimeFrom(check.serverNow ?? 0);
      const nextBaseline: BlinkStoredBaseline = { ...quietSnap.baseline, serverBaselineAt: nextAt };
      const saved = await saveBaselineToStorageChunked(nextBaseline, isStaleRun, () => {
        serverBaselineAt = nextAt;
        currentBaseline = nextBaseline;
        resetTurnState(quietSnapPerf);
      });
      if (saved.aborted) return state;
      const bytes = saved.bytes;
      writeStorageTab(false);
      syncCaptureTracking(quietSnap, false);
      await resolveNotesForBaseline(quietSnap.lockedKeyByEl, true);
      if (isStaleRun()) return state;
      // After a reload with no record and no file change since: the result saved before it, if there
      // is one for this page; otherwise what a fresh load shows
      const afterReload = restoredPending && !state.classification;
      let reloadFields: Partial<BlinkWatcherState> = {};
      if (afterReload && restoredSaved) {
        reloadFields = {
          classification: restoredSaved.classification,
          summary: restoredSaved.summary,
          peekStylesByKey: restoredSaved.peekStylesByKey,
          preview: Boolean(restoredSaved.preview)
        };
        log(`showing the result saved before the reload again on ${currentRoute}`);
      } else if (afterReload) {
        reloadFields = {
          classification: await classifyBlinkCollateralChunked({
            supportedDevServer: true,
            hooksInstalled: editTrackingActive,
            editedFiles: [],
            before: currentBaseline!.elements,
            after: currentBaseline!.elements,
            stylesheetRules: { before: currentBaseline!.sheetRules, after: currentBaseline!.sheetRules },
            ...(currentBaseline!.coverage ? { coverage: currentBaseline!.coverage } : {})
          }, { chunkMs })
        };
        if (isStaleRun()) return state;
        logReset('the page reloaded or the toolbar restarted and no result was saved for this page, so it shows what a fresh load shows');
      }
      restoredPending = false;
      restoredSaved = null;
      const next: BlinkWatcherState = {
        ...state,
        ...reloadFields,
        eligibleCount: quietSnap.eligibleCount,
        storageBytes: bytes,
        serverBaselineAt,
        editTrackingActive,
        disconnected: false,
        metrics: quietSnap.metrics
      };
      emitState(next);
      return next;
    } finally {
      running = false;
      if (rerunPending && !stopped) {
        rerunPending = false;
        scheduleEvaluation();
      }
    }
  };

  /** The newest command after which this page was found unchanged, or that changed files. */
  let commandCheckedAt = 0;
  /**
   * Agents don't get a result from before a command: it may have changed files. When its turn is over and it
   * changed none, the result still holds, so it is saved again with the time of this check.
   */
  const confirmAfterCommand = async (): Promise<void> => {
    const { summary } = state;
    if (!summary || state.preview || !currentBaseline || (!summarySaved && summary.status === 'no-change') || wasKept(summary)) return;
    const command = records.filter(isBlinkShellRecord).reduce<BlinkEditRecord | null>((a, b) => (a && a.serverAt >= b.serverAt ? a : b), null);
    if (!command || command.serverAt <= Math.max(commandCheckedAt, Date.parse(summary.updatedAt))) return;
    const over = turnEnd
      ? records.some(r => r.phase === 'stop' && r.serverAt >= command.serverAt && isSameBlinkSession(command, r))
      : serverNow - command.serverAt >= BLINK_TURN_GAP_FALLBACK_MS;
    if (!over) return;
    const seq = resetSeq;
    const readAt = new Date().toISOString();
    const check = await checkQuiet(currentBaseline.elements);
    if (!check || stopped || running || seq !== resetSeq || state.summary !== summary) return;
    commandCheckedAt = command.serverAt;
    if (check.guardError || check.externalEditedFiles.length > 0 || check.editedFiles.length > 0) return;
    state = { ...state, summary: { ...summary, updatedAt: readAt } };
    rememberResult(state);
    try { await postSummary({ ...summary, updatedAt: readAt }); } catch { /* best-effort */ }
  };

  /** Records came from the poll: freeze for an open turn, evaluate when one has ended. */
  const onRecords = () => {
    if (previewedThrough !== null && records.some(r => r.serverAt > previewedThrough!)) {
      previewedThrough = null;
    }
    if (stalledThrough !== null && records.some(r => r.serverAt > stalledThrough!)) {
      stalledThrough = null;
    }
    if (unupdatedTurnThrough !== null && records.some(r => r.serverAt > unupdatedTurnThrough!)) {
      unupdatedTurnThrough = null;
      pendingUnupdatedFiles = [];
      hotReloadDeadline = null;
    }
    const turn = readTurn();
    if (
      turn.status === 'open'
      || (turn.status === 'preview' && previewedThrough === turn.through)
      || (turn.status === 'stalled' && stalledThrough === turn.through)
      || (unupdatedTurnThrough !== null && (turn.status === 'closed' || turn.status === 'preview') && unupdatedTurnThrough === turn.through)
    ) {
      freeze();
      return;
    }
    if (running) return;
    if (holdUntil !== null) {
      if (turn.status === 'closed' || turn.status === 'preview' || turn.status === 'stalled') scheduleEvaluation();
      return;
    }
    if (!debounceTimer && (turn.status === 'closed' || turn.status === 'preview' || turn.status === 'stalled' || frozen)) scheduleEvaluation();
    else if (!debounceTimer && turn.status === 'none') void confirmAfterCommand();
  };

  const schedulePoll = (waitMs: number = recordPollMs) => {
    if (stopped) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => void pollRecords(), waitMs);
  };

  const pollRecords = async () => {
    pollTimer = null;
    if (stopped) return;
    if (serverSupported && editTrackingActive && currentBaseline && doc.visibilityState !== 'hidden') {
      const read = await refreshRecords();
      if (stopped) return;
      if (read) onRecords();
    }
    schedulePoll();
  };

  const onVisibility = () => {
    if (doc.visibilityState !== 'hidden') schedulePoll(0);
  };
  function scheduleEvaluation(overrideDelayMs?: number): void {
    if (stopped) return;
    if (!serverSupported && unsupportedInitialized) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    const now = nowPerf();
    const waitMs = overrideDelayMs !== undefined
      ? overrideDelayMs
      : (sawStylesheetInBatch ? Math.max(debounceMs, followupMs) : debounceMs);
    if (debounceStartAt === null) debounceStartAt = now;
    const maxWaitMs = sawStylesheetInBatch ? Math.max(waitMs * 2, 1600) : Math.max(waitMs * 3, 750);
    const delay = Math.max(0, Math.min(waitMs, debounceStartAt + maxWaitMs - now));
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceStartAt = null;
      void evaluateCycle();
    }, delay);
  }

  // ---- Input, mutation, resize, route, and lifecycle observers ------------------------------
  const onFocus = () => { lastFocusAt = nowClock(); };
  const onInput = (e: Event) => {
    if ('composedPath' in e && e.composedPath().some(n => n instanceof Element && isLuciElement(n))) return;
    if (e.target instanceof Element && isLuciElement(e.target)) return;
    if (e.type === 'pointerdown' && nowClock() - lastFocusAt < 150) return;
    lastUserInputAt = nowClock();
  };
  win.addEventListener('focus', onFocus);
  doc.addEventListener('pointerdown', onInput, true);
  doc.addEventListener('keydown', onInput, true);
  doc.addEventListener('input', onInput, true);

  const onResize = () => {
    if (stopped || !currentBaseline) return;
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    if (
      Math.abs(vw - currentBaseline.viewport.width) >= BLINK_VIEWPORT_RESET_PX
      || Math.abs(vh - currentBaseline.viewport.height) >= BLINK_VIEWPORT_RESET_PX
    ) {
      scheduleEvaluation();
    }
  };
  win.addEventListener('resize', onResize);

  const onSheetLoad = (e: Event) => {
    if (stopped) return;
    const t = e.target;
    const href = t instanceof Element ? stylesheetLinkHref(t) : null;
    if (href) {
      if (!serverSupported) return;
      // Styles change when the sheet loads, with no further DOM mutation
      sawStylesheetInBatch = true;
      changedSinceBaseline = true;
      changedSinceShadow = true;
      // While the first baseline is taken it may miss these styles: look again after it, nothing was edited
      if (currentBaseline) markUpdatedFile(href);
      scheduleEvaluation();
    }
  };
  doc.addEventListener('load', onSheetLoad, true);

  const onFontsLoadingDone = () => {
    // Also while the first baseline is taken: it may have measured the text before this font
    if (stopped || !serverSupported) return;
    changedSinceBaseline = true;
    changedSinceShadow = true;
    scheduleEvaluation();
  };
  const fontSet = (doc as Document & { fonts?: FontFaceSet }).fonts;
  fontSet?.addEventListener?.('loadingdone', onFontsLoadingDone);

  const onRouteChange = () => {
    if (stopped) return;
    const nextRoute = getRoute();
    if (nextRoute === currentRoute) return;
    const previousRoute = currentRoute;
    currentRoute = nextRoute;
    // The saved result belongs to the page that was left
    clearSavedResult();
    restoredPending = false;
    restoredSaved = null;
    logReset(`the page moved from ${previousRoute} to ${nextRoute}, so it starts a new baseline there`);
    resetSeq += 1;
    routeResetPending = true;
    rerunPending = false;
    unsupportedEditSeen = false;
    sawStylesheetInBatch = false;
    styleMutatedDuringSettle = false;
    resetTurnState();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    debounceStartAt = null;
    currentBaseline = null;
    seenInBeforeEls = new WeakSet<Element>();
    beforeLockedKeyByEl = new WeakMap<Element, string>();
    resolvedNoteEls.clear();
    currentBaselineNoteIds = undefined;
    styleAnimatedInSettle = new WeakSet<Element>();
    lastSettleAnimatedEls = new WeakSet<Element>();
    runtimeStyleEls = new WeakSet<Element>();
    animatedQuietElements = new WeakSet<Element>();
    quietStreaks.clear();
    emitState({
      ...state,
      classification: null,
      summary: null,
      peekStylesByKey: {},
      preview: false
    });
    scheduleEvaluation();
  };

  let origPushState: History['pushState'] | undefined;
  let origReplaceState: History['replaceState'] | undefined;
  let wrappedPushState: History['pushState'] | undefined;
  let wrappedReplaceState: History['replaceState'] | undefined;
  try {
    if (win.history && typeof win.history.pushState === 'function') {
      origPushState = win.history.pushState;
      wrappedPushState = function (this: History, ...args: Parameters<History['pushState']>) {
        const res = origPushState!.apply(this, args);
        onRouteChange();
        return res;
      };
      win.history.pushState = wrappedPushState;
    }
    if (win.history && typeof win.history.replaceState === 'function') {
      origReplaceState = win.history.replaceState;
      wrappedReplaceState = function (this: History, ...args: Parameters<History['replaceState']>) {
        const res = origReplaceState!.apply(this, args);
        onRouteChange();
        return res;
      };
      win.history.replaceState = wrappedReplaceState;
    }
  } catch {
    // ignore locked history object
  }
  win.addEventListener('popstate', onRouteChange);
  win.addEventListener('hashchange', onRouteChange);

  const onPageHide = (e?: Event) => {
    if (e && 'persisted' in e && (e as PageTransitionEvent).persisted) return;
    writeStorageTab(true);
    broadcastTab('bye');
  };
  const onPageShow = () => {
    if (stopped || serverBaselineAt === null) return;
    writeStorageTab(false);
    broadcastTab('heartbeat');
  };
  win.addEventListener('pagehide', onPageHide);
  win.addEventListener('pageshow', onPageShow);

  const styleObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(records => {
        processStyleRecords(records);
      })
    : null;
  if (styleObserver && doc.body) {
    styleObserver.observe(doc.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['style']
    });
  }

  const observer = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(records => {
        if (stopped) return;
        let sawNonLuci = false;
        for (const m of records) {
          if (isLuciOrPeekMutation(m)) continue;
          if (!serverSupported) {
            if (unsupportedInitialized && firstReactContent(m)) {
              unsupportedInitialized = false;
              unsupportedEditSeen = false;
              scheduleEvaluation();
              continue;
            }
            if (unsupportedInitialized && isReplacedStylesheetLink(m, doc, win.location.href)) {
              markUnsupportedHotReload();
            }
            continue;
          }
          if (
            m.type === 'attributes'
            && m.attributeName === 'style'
            && m.target instanceof Element
            && (animatedQuietElements.has(m.target) || lastSettleAnimatedEls.has(m.target))
          ) {
            continue;
          }
          sawNonLuci = true;
          if (touchesStylesheet(m)) sawStylesheetInBatch = true;
          recordMutationFileUpdates(m);
        }
        if (serverSupported && sawNonLuci) {
          changedSinceBaseline = true;
          changedSinceShadow = true;
          scheduleEvaluation();
        }
      })
    : null;

  if (observer) {
    if (doc.body) {
      observer.observe(doc.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeOldValue: true,
        characterData: true
      });
    }
    if (doc.head) {
      observer.observe(doc.head, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeOldValue: true,
        characterData: true
      });
    }
  }

  doc.addEventListener('visibilitychange', onVisibility);
  schedulePoll();

  return {
    run: (runOpts) => evaluateCycle(runOpts),
    keepChanges: async () => {
      if (stopped) return state;
      const minKeepAt = unupdatedTurnThrough !== null ? unupdatedTurnThrough + BLINK_GUARD_MARGIN_MS + 1 : 0;
      resetSeq += 1;
      const myResetSeq = resetSeq;
      try {
        win.localStorage?.setItem(keptKey(), new Date().toISOString());
      } catch {
        // No storage: the other tabs keep their result
      }
      clearSavedResult();
      restoredPending = false;
      restoredSaved = null;
      logReset('the changes were kept (Keep changes), so the baseline is the page as it is now');
      rerunPending = false;
      routeResetPending = false;
      sawStylesheetInBatch = false;
      styleMutatedDuringSettle = false;
      resetTurnState();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      debounceStartAt = null;

      let ctx: BlinkContextGetResponse | null = null;
      try {
        ctx = await options.bridge.getBlinkContext();
      } catch {
        if (stopped || myResetSeq !== resetSeq) return state;
        const next: BlinkWatcherState = { ...state, disconnected: true };
        emitState(next);
        return next;
      }
      if (stopped || myResetSeq !== resetSeq) return state;

      serverBaselineAt = Math.max(baselineTimeFrom(ctx.serverBaselineAt), minKeepAt);
      applyContext(ctx);
      serverSupported = ctx.supported && detectPageReactViteMarkers(doc).supported;
      if (!serverSupported) {
        unsupportedInitialized = true;
        unsupportedEditSeen = false;
        currentBaseline = null;
        return emitUnsupportedState(false);
      }
      unsupportedInitialized = false;
      unsupportedEditSeen = false;

      const snap = await captureSnapshot();
      const isKeepStale = () => stopped || myResetSeq !== resetSeq;
      if (isKeepStale()) return state;

      const nextBaseline: BlinkStoredBaseline = { ...snap.baseline, serverBaselineAt };
      const saved = await saveBaselineToStorageChunked(nextBaseline, isKeepStale, () => {
        currentBaseline = nextBaseline;
        resetTurnState();
      });
      if (saved.aborted) return state;
      const bytes = saved.bytes;
      writeStorageTab(false);
      broadcastTab('heartbeat');
      syncCaptureTracking(snap, true);
      await resolveNotesForBaseline(snap.lockedKeyByEl, true);
      if (isKeepStale()) return state;

      const emptyResult: BlinkClassificationResult = {
        status: 'no-change',
        summaryLine: BLINK_TEXT.noVisibleChange,
        changesNotChecked: false,
        partlyChecked: Boolean(snap.baseline.coverage),
        canShowCleanLine: false,
        sideEffects: [],
        askedFor: [],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: [],
        ...(snap.baseline.coverage
          ? { coverageLine: BLINK_TEXT.coverageLine(snap.baseline.coverage.checked, snap.baseline.coverage.total, snap.baseline.coverage.reason) }
          : {})
      };

      const emptySummary = buildBlinkSummaryPayload(emptyResult, getPageUrl());
      try {
        await options.bridge.postBlinkSummary(emptySummary);
        summarySaved = true;
      } catch {
        // best-effort
      }
      if (stopped || myResetSeq !== resetSeq) return state;

      const next: BlinkWatcherState = {
        classification: emptyResult,
        summary: emptySummary,
        peekStylesByKey: {},
        eligibleCount: snap.eligibleCount,
        cap,
        storageBytes: bytes,
        serverBaselineAt,
        editTrackingActive,
        supported: true,
        disconnected: false,
        metrics: snap.metrics
      };
      emitState(next);
      return next;
    },
    getState: () => state,
    setAnnotations: (ann) => {
      currentAnnotation = ann;
      void syncAnnotations();
    },
    syncAnnotations,
    stop: () => {
      stopped = true;
      resetSeq += 1;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearTimeout(pollTimer);
      clearInterval(heartbeatInterval);
      doc.removeEventListener('visibilitychange', onVisibility);
      observer?.disconnect();
      styleObserver?.disconnect();
      resourceObserver?.disconnect();
      win.removeEventListener('focus', onFocus);
      doc.removeEventListener('pointerdown', onInput, true);
      doc.removeEventListener('keydown', onInput, true);
      doc.removeEventListener('input', onInput, true);
      win.removeEventListener('resize', onResize);
      doc.removeEventListener('load', onSheetLoad, true);
      fontSet?.removeEventListener?.('loadingdone', onFontsLoadingDone);
      win.removeEventListener('popstate', onRouteChange);
      win.removeEventListener('hashchange', onRouteChange);
      try {
        if (win.history && wrappedPushState && win.history.pushState === wrappedPushState && origPushState) {
          win.history.pushState = origPushState;
        }
        if (win.history && wrappedReplaceState && win.history.replaceState === wrappedReplaceState && origReplaceState) {
          win.history.replaceState = origReplaceState;
        }
      } catch {
        // ignore locked history
      }
      win.removeEventListener('pagehide', onPageHide);
      win.removeEventListener('pageshow', onPageShow);
      writeStorageTab(true);
      broadcastTab('bye');
      try { channel?.close(); } catch { /* ignore */ }
      summaryTabs.close();
    }
  };
}
