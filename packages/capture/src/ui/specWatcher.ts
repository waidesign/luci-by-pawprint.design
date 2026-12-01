/**
 * Changed-component watcher & 2-width On spec runner (v0.7, Brief 01 req. 5, 6, 7, 8).
 *
 * - Watches DOM and stylesheet mutations (debounced 250ms) and reload baselines in sessionStorage.
 * - Re-checks ONLY changed components (plus components currently in drift) using one shared
 *   liveSnapshot(doc) per batch so typical checks stay well under 2 seconds.
 * - Checks at 2 widths (project breakpoints from .luci/design/ when present, else 375px and 1440px),
 *   skipping the second width when no media queries style the component and reusing a warm hidden
 *   same-origin iframe when media queries do apply (with graceful fallback if framing is blocked).
 * - Enforces "prefer No rule over a wrong verdict": ambiguous matches never guess.
 */
import {
  DEFAULT_SPEC_WIDTHS,
  SPEC_REASON_MESSAGES,
  evaluateSpecVerdict,
  formatWidthNotCheckedNote,
  readComponentFile,
  type ComponentSpec,
  type SpecComponent,
  type SpecDifference,
  type SpecVerdictReason
} from '@luci-dev/format/capture';
import { componentType } from '../component.js';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import type { ElementSnapshot } from '../model.js';
import { pageComponents } from '../page.js';
import { LUCI_FRAME_NAME, mediaQueriesFor } from '../responsive.js';
import {
  captureComponent,
  checkAgainst,
  liveSnapshot,
  readComponentStates,
  type DesignChoice,
  type LiveSnapshot
} from './tools.js';

export interface SpecRuleFile {
  /** Flat file name inside .luci/design/ (e.g. 'example-com.component.card.design.md'). */
  file: string;
  name: string;
  type: string;
  selector?: string;
  markdown: string;
  origin?: 'capture' | 'figma' | 'manual' | 'update-rule' | 'authored';
  figmaStatus?: 'matched' | 'unmatched' | 'waiting-for-build' | 'skipped' | 'orphaned';
  figmaSelector?: string;
  figmaComponent?: string;
  unconfirmedTokens?: readonly string[];
}

export interface SpecWatcherOptions {
  doc?: Document;
  /** Load saved component rule files (.luci/design/*.design.md). */
  loadRules: () => Promise<SpecRuleFile[]>;
  /** Current known verdicts / bindings from `.luci/local/on-spec.json`. */
  existingVerdicts?: () => SpecComponent[];
  /** Invoked whenever changed components are evaluated. */
  onVerdicts: (verdicts: SpecComponent[], widths: number[], meta?: { replace?: boolean }) => void;
  /** Quiet window after last DOM/CSS mutation (default 250ms). */
  debounceMs?: number;
  /** Hard timeout for secondary width iframe (default 1500ms). */
  frameTimeoutMs?: number;
  /** Session storage key for reload-resilient baselines. */
  storageKey?: string;
}

export interface SpecWatcherHandle {
  /** Run an immediate check (forceAll checks every candidate even if unchanged). */
  run(options?: { forceAll?: boolean }): Promise<SpecComponent[]>;
  /** Remember an explicit selector -> ruleFile binding on this route. */
  bindRule(selector: string, ruleFile: string): void;
  /** Forget an explicit selector or ruleFile binding when a rule is deleted or undone. */
  unbindRule(selector?: string, ruleFile?: string): void;
  /** Look up the latest evaluated verdict for a live element (used by optional hover badge). */
  verdictForElement(el: Element): SpecComponent | null;
  /** Stop observers and remove any warm hidden iframe. */
  stop(): void;
}

const WATCH_PROPS = [
  'color', 'background-color', 'opacity', 'box-shadow',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'gap', 'display', 'flex-direction', 'align-items', 'justify-content'
] as const;

export const SPEC_BASELINES_KEY = 'luci.onSpec.baselines';

/** Extract breakpoint pair [narrow, wide]: baseline system files first if stored, then component ## Responsive sections, else [375, 1440]. */
export function extractProjectWidths(rules: readonly SpecRuleFile[]): [number, number] {
  const readResponsiveWidths = (list: readonly SpecRuleFile[]): [number, number] | null => {
    const widths = new Set<number>();
    for (const r of list) {
      const resp = /##\s+Responsive\b([\s\S]*?)(?:\n##\s|$)/i.exec(r.markdown)?.[1];
      if (!resp) continue;
      for (const m of resp.matchAll(/\b(\d{3,4})px\b/g)) {
        const n = Number(m[1]);
        if (n >= 320 && n <= 2560) widths.add(n);
      }
    }
    const sorted = [...widths].sort((a, b) => a - b);
    return sorted.length >= 2 ? [sorted[0]!, sorted[sorted.length - 1]!] : null;
  };

  const baselineRules = rules.filter(r => r.file.includes('.system.') || /^project\.system\./.test(r.file));
  return (
    readResponsiveWidths(baselineRules) ??
    readResponsiveWidths(rules) ??
    [DEFAULT_SPEC_WIDTHS[0], DEFAULT_SPEC_WIDTHS[1]]
  );
}

const LANDMARK_LABELS: Record<string, string> = {
  header: 'Header',
  footer: 'Footer',
  nav: 'Navigation',
  main: 'Main',
  aside: 'Aside'
};

/**
 * Clean human-readable label for a live component in On spec lists and Spec reports.
 * Prefers the component name (data-component, React/Vue component name, matched Figma
 * component, or saved rule name), then aria-label / aria-labelledby / landmark names,
 * falling back to heading or visible text only when there is no component name.
 */
export function displayNameForElement(
  el: Element,
  entry: ElementSnapshot,
  ruleName?: string | null,
  figmaComponent?: string | null
): string {
  const dataComp = el.getAttribute('data-component')?.trim();
  if (dataComp) return dataComp;
  const fwName = readNearestFrameworkComponentName(el)[0]?.trim();
  if (fwName) return fwName;
  if (figmaComponent?.trim()) return figmaComponent.trim();
  if (ruleName?.trim()) return ruleName.trim();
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
  const landmark = LANDMARK_LABELS[tag];
  if (landmark) return landmark;

  const heading = el.querySelector('h1, h2, h3, h4, h5, h6');
  const rawText = (heading
    ? ((heading as HTMLElement).innerText || heading.textContent || '')
    : ((el as HTMLElement).innerText || el.textContent || '')
  ).trim().replace(/\s+/g, ' ');
  if (rawText) return rawText.slice(0, 40);
  return componentType(entry);
}

const normalizeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function parseRuleSelector(markdown: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (!fm) return undefined;
  const m = /^selector:\s*(.+)$/m.exec(fm);
  return m?.[1]?.trim().replace(/^["']|["']$/g, '') || undefined;
}

function componentIdFor(selector: string, pageUrl: string): string {
  try {
    const u = new URL(pageUrl);
    return `${selector}::${u.pathname}`;
  } catch {
    return `${selector}::/`;
  }
}

function elementFingerprint(win: Window, el: Element): string {
  const cs = win.getComputedStyle(el);
  const parts: string[] = [];
  for (const prop of WATCH_PROPS) parts.push(cs.getPropertyValue(prop).trim());
  const r = el.getBoundingClientRect();
  parts.push(`${Math.round(r.width * 2) / 2}x${Math.round(r.height * 2) / 2}`);
  parts.push((el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 120));
  return parts.join('|');
}

function isLuciNode(node: Node | null): boolean {
  for (let n: Node | null = node; n; n = n.parentNode) {
    if (n instanceof Element) {
      const tag = n.tagName.toLowerCase();
      if (n.hasAttribute(LUCI_UI_ATTRIBUTE) || tag.startsWith('luci-')) return true;
      if (n.tagName === 'IFRAME' && (n as HTMLIFrameElement).name === LUCI_FRAME_NAME) return true;
    }
  }
  return false;
}

function isLuciMutation(m: MutationRecord): boolean {
  if (isLuciNode(m.target)) return true;
  if (m.type === 'childList') {
    const nodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
    if (nodes.length > 0 && nodes.every(n => isLuciNode(n))) return true;
  }
  return false;
}

interface MatchedRule {
  rule: SpecRuleFile | null;
  ambiguous: boolean;
}

const isFigmaRule = (r: SpecRuleFile): boolean => {
  if (r.origin && r.origin !== 'figma') return false;
  const mdOrigin = /^origin:\s*([a-z-]+)\b/m.exec(r.markdown)?.[1];
  if (mdOrigin) return mdOrigin === 'figma';
  return r.origin === 'figma' || /^figma-com\./.test(r.file);
};

const isUnboundFigmaRule = (r: SpecRuleFile): boolean =>
  isFigmaRule(r) && (r.figmaStatus === 'orphaned' || r.figmaStatus === 'unmatched' || r.figmaStatus === 'waiting-for-build' || r.figmaStatus === 'skipped');

function polishFigmaDifferences(diffs: SpecDifference[], rule: SpecRuleFile): SpecDifference[] {
  if (!isFigmaRule(rule)) return diffs;
  const blocked = new Set((rule.unconfirmedTokens ?? []).map(t => t.trim()).filter(Boolean));
  return diffs.map(d => {
    let expected = d.expected;
    let comment = d.comment;
    for (const tok of blocked) {
      const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const parensRx = new RegExp(`\\s*\\(\`?${esc}\`?\\)`, 'g');
      expected = expected.replace(parensRx, '').trim();
      comment = comment.replace(parensRx, '').trim();
      const bareRx = new RegExp(`\\s*${esc}`, 'g');
      expected = expected.replace(bareRx, '').trim();
      comment = comment.replace(bareRx, '').trim();
    }
    const tokenMatch = /\((--[A-Za-z0-9_-]+)\)/.exec(expected);
    const tokenHint = tokenMatch && !blocked.has(tokenMatch[1]!) ? `, token ${tokenMatch[1]}` : '';
    if (!comment.includes(rule.file)) {
      comment = `${comment} (Figma rule ${rule.file}${tokenHint})`;
    }
    return { ...d, expected, comment };
  });
}

function findNearestReactOwner(el: Element): { fiber: unknown; name: string } | null {
  const rec = el as unknown as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!key.startsWith('__reactFiber$') && !key.startsWith('__reactInternalInstance$')) continue;
    let fiber = rec[key] as { type?: unknown; return?: unknown } | null | undefined;
    let steps = 0;
    while (fiber && steps++ < 12) {
      const t = fiber.type as { displayName?: string; name?: string } | string | undefined;
      if (typeof t === 'function' || (typeof t === 'object' && t !== null)) {
        const n = t.displayName || t.name;
        if (n && /^[A-Z]/.test(n)) {
          return { fiber, name: n };
        }
      }
      fiber = fiber.return as typeof fiber;
    }
  }
  return null;
}

function readNearestFrameworkComponentName(el: Element): string[] {
  const ownReact = findNearestReactOwner(el);
  if (ownReact) {
    const parentReact = el.parentElement ? findNearestReactOwner(el.parentElement) : null;
    // An internal child element shares the same nearest owner fiber as its parent; only the component's own root matches it
    if (parentReact && parentReact.fiber === ownReact.fiber) return [];
    return [ownReact.name];
  }
  const rec = el as unknown as Record<string, unknown>;
  const vue = rec.__vueParentComponent as { type?: { name?: string; __name?: string } } | undefined;
  if (vue) {
    const parentVue = (el.parentElement as unknown as Record<string, unknown> | null)?.__vueParentComponent;
    if (parentVue && parentVue === vue) return [];
    const n = vue.type?.__name || vue.type?.name;
    return n ? [n] : [];
  }
  return [];
}

/**
 * Unambiguously match a live DOM element to a saved component rule (Approved Question 4 + Brief 02):
 * 1. Explicit binding from a previous check/verdict on this route.
 * 2. Unique frontmatter or confirmed Figma selector match.
 * 3. Figma component binding (data-component / aria-label / framework component name) + capture name match.
 * 4. Unique component-name match (if multiple rules share the name -> ambiguous -> No rule).
 * Rules whose Figma layer is orphaned, unmatched, waiting-for-build, or skipped stay "No rule".
 */
export function matchRuleForElement(
  el: Element,
  entry: ElementSnapshot,
  rules: readonly SpecRuleFile[],
  explicitBindings: ReadonlyMap<string, string>
): MatchedRule {
  const componentRules = rules.filter(r => !r.file.includes('.collection.') && !r.file.includes('.system.'));
  if (componentRules.length === 0) return { rule: null, ambiguous: false };

  // 1. Explicit selector binding
  const boundFile = explicitBindings.get(entry.selector);
  if (boundFile) {
    const clean = boundFile.replace(/^\.luci\/design\//, '');
    const found = componentRules.find(r => r.file === clean);
    if (found) {
      if (isUnboundFigmaRule(found)) return { rule: null, ambiguous: false };
      return { rule: found, ambiguous: false };
    }
  }

  const eligibleRules = componentRules.filter(r => !isUnboundFigmaRule(r));
  if (eligibleRules.length === 0) return { rule: null, ambiguous: false };

  // 2. Frontmatter or confirmed Figma selector match
  const selectorMatches = eligibleRules.filter(r => {
    const sel = r.selector || parseRuleSelector(r.markdown) || r.figmaSelector;
    if (!sel) return false;
    if (sel === entry.selector) return true;
    try { return el.matches(sel); } catch { return false; }
  });
  if (selectorMatches.length === 1) return { rule: selectorMatches[0]!, ambiguous: false };
  if (selectorMatches.length > 1) return { rule: null, ambiguous: true };

  // 3. Explicit component hint (data-component / aria-label / React or Vue owner name)
  const attrHint = normalizeName(
    el.getAttribute('data-component') ||
    el.getAttribute('aria-label') ||
    ''
  );
  const fwHints = readNearestFrameworkComponentName(el).map(n => normalizeName(n));
  const hints = [...new Set([attrHint, ...fwHints].filter(Boolean))];
  if (hints.length > 0) {
    const compactHints = hints.map(h => h.replace(/\s+/g, ''));
    const figmaMatches = eligibleRules.filter(r => {
      if (!isFigmaRule(r) || !r.figmaComponent) return false;
      const target = normalizeName(r.figmaComponent).replace(/\s+/g, '');
      return compactHints.includes(target);
    });
    if (figmaMatches.length === 1) return { rule: figmaMatches[0]!, ambiguous: false };
    if (figmaMatches.length > 1) return { rule: null, ambiguous: true };

    if (attrHint) {
      const nameMatches = eligibleRules.filter(r => normalizeName(r.name) === attrHint);
      if (nameMatches.length === 1) return { rule: nameMatches[0]!, ambiguous: false };
      if (nameMatches.length > 1) return { rule: null, ambiguous: true };
    }
  }

  return { rule: null, ambiguous: false };
}

function findBySelector(doc: Document, selector: string): Element | null {
  if (!selector.includes(' >> ')) {
    try { return doc.querySelector(selector); } catch { return null; }
  }
  const parts = selector.split(' >> ');
  let cur: Document | Element | ShadowRoot = doc;
  for (const part of parts) {
    try {
      const next: Element | null = (cur as Document | Element).querySelector(part);
      if (!next) return null;
      cur = next.shadowRoot ?? next;
    } catch {
      return null;
    }
  }
  return cur instanceof Element ? cur : null;
}

/** Capture a live DOM element as a fresh .design.md string (used by "Update rule"). */
export async function captureElementRuleMarkdown(el: Element, doc: Document = el.ownerDocument): Promise<string | null> {
  const live = liveSnapshot(doc);
  let entry: ElementSnapshot | null = null;
  for (let n: Element | null = el; n && !entry; n = n.parentElement) entry = live.entryFor(n);
  if (!entry) return null;
  const { states } = await readComponentStates(live, entry);
  const res = captureComponent(live, entry, {}, { states });
  return res.ok ? res.output.markdown : null;
}

function loadBaselines(win: Window, key: string): Record<string, string> {
  try {
    const raw = win.sessionStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveBaselines(win: Window, key: string, map: Record<string, string>): void {
  try {
    win.sessionStorage.setItem(key, JSON.stringify(map));
  } catch {
    // sessionStorage unavailable (e.g., private mode / sandbox)
  }
}

function readBuiltSpec(live: LiveSnapshot, entry: ElementSnapshot): ComponentSpec | null {
  const cap = captureComponent(live, entry, {}, { states: [] });
  if (!cap.ok) return null;
  const parsed = readComponentFile(cap.output.markdown);
  return parsed.ok ? parsed.value : null;
}

const waitFrames = (win: Window, n = 2) => new Promise<void>(resolve => {
  const step = (left: number) => (left ? win.requestAnimationFrame(() => step(left - 1)) : resolve());
  step(n);
});

/**
 * Start watching the page for component changes and running On spec checks (~2s target).
 */
export function startSpecWatcher(options: SpecWatcherOptions): SpecWatcherHandle {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? window;
  const debounceMs = options.debounceMs ?? 250;
  const frameTimeoutMs = options.frameTimeoutMs ?? 1500;
  const storageKey = options.storageKey ?? SPEC_BASELINES_KEY;

  const explicitBindings = new Map<string, string>();
  const latestById = new Map<string, SpecComponent>();
  const selectorById = new Map<string, string>();
  let baselines = loadBaselines(win, `${storageKey}:${win.location.pathname}`);

  let warmFrame: HTMLIFrameElement | null = null;
  let warmFrameUrl = '';
  let warmFrameReady = false;
  let warmFrameBlocked = false;
  let warmFrameBaseStyles = new Set<string>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerunRequested = false;
  let suppressingMutations = false;
  let observer: MutationObserver | null = null;

  /**
   * Suppress MutationObserver callbacks while Luci probes element states (`readComponentStates`
   * toggles inline `style`/`disabled`) or mounts its hidden width iframe, and drain any queued
   * records before re-enabling so self-induced mutations never re-trigger an infinite loop.
   */
  async function withMutedObserver<T>(fn: () => Promise<T>): Promise<T> {
    suppressingMutations = true;
    try {
      return await fn();
    } finally {
      observer?.takeRecords();
      suppressingMutations = false;
    }
  }

  const destroyWarmFrame = () => {
    if (warmFrame) {
      warmFrame.remove();
      warmFrame = null;
      warmFrameUrl = '';
      warmFrameReady = false;
      warmFrameBaseStyles = new Set<string>();
    }
  };

  /** Sync dynamically added/HMR <style> tags from doc.head into the warm iframe head. */
  const syncMirroredHeadStyles = (fdoc: Document) => {
    const fhead = fdoc.head;
    if (!fhead) return;
    for (const old of Array.from(fhead.querySelectorAll('style[data-luci-sync-style]'))) {
      old.remove();
    }
    for (const s of Array.from(doc.head?.querySelectorAll('style') ?? [])) {
      if (isLuciNode(s)) continue;
      const css = s.textContent ?? '';
      if (!css || warmFrameBaseStyles.has(css)) continue;
      const clone = fdoc.createElement('style');
      clone.setAttribute(LUCI_UI_ATTRIBUTE, '1');
      clone.setAttribute('data-luci-sync-style', '1');
      if (s.media) clone.media = s.media;
      clone.textContent = css;
      fhead.appendChild(clone);
    }
  };

  /** Lazily create or resize one hidden same-origin iframe to avoid full page reloads per HMR. */
  async function getWarmFrameDoc(width: number, waitSelector?: string): Promise<Document | null> {
    if (warmFrameBlocked || stopped) return null;
    const url = win.location.href;
    if (!warmFrame || warmFrameUrl !== url) {
      destroyWarmFrame();
      warmFrameUrl = url;
      warmFrameReady = false;
      const iframe = doc.createElement('iframe');
      iframe.name = LUCI_FRAME_NAME;
      iframe.setAttribute(LUCI_UI_ATTRIBUTE, '1');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      iframe.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;height:900px;border:0;visibility:hidden;pointer-events:none;`;
      warmFrame = iframe;

      const loaded = await new Promise<boolean>(resolve => {
        const timeout = setTimeout(() => resolve(false), frameTimeoutMs);
        iframe.onload = () => { clearTimeout(timeout); resolve(true); };
        iframe.onerror = () => { clearTimeout(timeout); resolve(false); };
        iframe.src = url;
        doc.body.appendChild(iframe);
      });
      if (!loaded) {
        warmFrameBlocked = true;
        destroyWarmFrame();
        return null;
      }
      try {
        const fdoc = iframe.contentDocument;
        if (!fdoc || !fdoc.body) {
          warmFrameBlocked = true;
          destroyWarmFrame();
          return null;
        }
        warmFrameBaseStyles = new Set(
          Array.from(fdoc.querySelectorAll('style')).map(s => s.textContent ?? '').filter(Boolean)
        );
        warmFrameReady = true;
      } catch {
        warmFrameBlocked = true;
        destroyWarmFrame();
        return null;
      }
    }

    if (!warmFrame || !warmFrameReady) return null;
    warmFrame.style.width = `${width}px`;
    const fwin = warmFrame.contentWindow;
    let fdoc: Document | null = null;
    try {
      fdoc = warmFrame.contentDocument;
    } catch {
      warmFrameBlocked = true;
      destroyWarmFrame();
      return null;
    }
    if (!fdoc) return null;
    syncMirroredHeadStyles(fdoc);
    if (waitSelector && !findBySelector(fdoc, waitSelector)) {
      const deadline = Date.now() + frameTimeoutMs;
      while (!stopped && Date.now() < deadline && !findBySelector(fdoc, waitSelector)) {
        await new Promise(r => setTimeout(r, 40));
      }
    }
    if (fwin) await waitFrames(fwin, 2);
    return fdoc;
  }

  async function evaluateBatch(runOpts: { forceAll?: boolean } = {}): Promise<SpecComponent[]> {
    if (stopped) return [];
    if (running) {
      rerunRequested = true;
      return [...latestById.values()];
    }
    running = true;
    try {
      const rules = await options.loadRules();
      const widths = extractProjectWidths(rules);
      const existing = options.existingVerdicts?.() ?? [];
      for (const prev of existing) {
        if (!latestById.has(prev.id)) {
          latestById.set(prev.id, prev);
          selectorById.set(prev.id, prev.selector);
        }
      }

      const live = liveSnapshot(doc);
      const pageUrl = win.location.href;
      const pagePath = (() => { try { return new URL(pageUrl).pathname; } catch { return '/'; } })();
      const [narrowWidth, wideWidth] = widths;
      const curWidth = Math.round(win.innerWidth || 0);
      const isRealOrigin = win.location.protocol === 'http:' || win.location.protocol === 'https:';
      const liveMatchesWidth = curWidth === narrowWidth || curWidth === wideWidth ? curWidth : null;

      // Discover candidate elements: explicitly bound selectors + saved rule selectors + pageComponents()
      const seenEls = new Set<Element>();
      const candidates: { el: Element; entry: ElementSnapshot }[] = [];

      const addCandidate = (el: Element | null) => {
        if (!el || isLuciNode(el) || seenEls.has(el)) return;
        const entry = live.entryFor(el);
        if (entry) {
          seenEls.add(el);
          candidates.push({ el, entry });
        }
      };

      for (const sel of explicitBindings.keys()) {
        addCandidate(findBySelector(doc, sel));
      }
      const wantedComponentHints = new Set<string>();
      for (const rule of rules) {
        if (rule.file.includes('.collection.') || rule.file.includes('.system.')) continue;
        if (isUnboundFigmaRule(rule)) continue;
        if (isFigmaRule(rule) && rule.figmaComponent) {
          wantedComponentHints.add(normalizeName(rule.figmaComponent).replace(/\s+/g, ''));
        }
        if (rule.name) {
          wantedComponentHints.add(normalizeName(rule.name).replace(/\s+/g, ''));
        }
        const sel = rule.selector || parseRuleSelector(rule.markdown) || rule.figmaSelector;
        if (!sel) continue;
        if (sel.includes(' >> ')) {
          addCandidate(findBySelector(doc, sel));
        } else {
          try {
            const matched = Array.from(doc.querySelectorAll(sel)).slice(0, 25);
            for (const el of matched) addCandidate(el);
          } catch {
            // ignore invalid CSS selector in a rule file
          }
        }
      }
      if (wantedComponentHints.size > 0) {
        const countByHint = new Map<string, number>();
        for (const el of live.nodes) {
          if (!el || isLuciNode(el) || seenEls.has(el)) continue;
          const attrHint = normalizeName(el.getAttribute('data-component') || el.getAttribute('aria-label') || '');
          const fwHints = readNearestFrameworkComponentName(el).map(n => normalizeName(n));
          const compactHints = [...new Set([attrHint, ...fwHints].filter(Boolean))].map(h => h.replace(/\s+/g, ''));
          const matchedHint = compactHints.find(h => wantedComponentHints.has(h));
          if (!matchedHint) continue;
          const count = countByHint.get(matchedHint) ?? 0;
          if (count >= 25) continue;
          countByHint.set(matchedHint, count + 1);
          addCandidate(el);
        }
      }
      for (const entry of pageComponents(live.snapshot)) {
        addCandidate(live.nodes[entry.id] ?? null);
      }

      const nextBaselines: Record<string, string> = { ...baselines };
      const dirty: { el: Element; entry: ElementSnapshot; id: string; match: MatchedRule }[] = [];
      const matchedRuleIds = new Set<string>();
      const changedIds = new Set<string>();
      const hasPriorBaselines = Object.keys(baselines).length > 0;

      for (const { el, entry } of candidates) {
        const id = componentIdFor(entry.selector, pageUrl);
        const fp = elementFingerprint(win, el);
        const prevFp = baselines[id];
        nextBaselines[id] = fp;
        const prevVerdict = latestById.get(id);
        const match = matchRuleForElement(el, entry, rules, explicitBindings);
        const changed = prevFp !== undefined && prevFp !== fp;
        const isFirstRun = !hasPriorBaselines || prevVerdict === undefined;
        if (match.rule !== null) matchedRuleIds.add(id);
        if (changed) changedIds.add(id);

        // Only evaluate elements that match a saved rule, genuinely changed on the page, or hit an ambiguous rule collision.
        // Never dump every untouched element on the page as "No rule" on initial load or Re-check.
        const shouldCheck =
          (match.rule !== null && (Boolean(runOpts.forceAll) || changed || prevVerdict?.state === 'drift' || isFirstRun)) ||
          changed ||
          match.ambiguous;

        if (shouldCheck) {
          dirty.push({ el, entry, id, match });
        }
      }

      // Prune stale entries on the current page whose rule was deleted/no longer matches,
      // or transition orphaned/unbound Figma rules into visible "No rule" rows instead of Drift.
      let pruned = false;
      const unboundFigmaFiles = new Set(
        rules.filter(r => isUnboundFigmaRule(r)).map(r => r.file)
      );
      for (const [id, prev] of Array.from(latestById.entries())) {
        if (!id.endsWith(`::${pagePath}`)) continue;
        const prevCleanRule = prev.ruleFile ? prev.ruleFile.replace(/^\.luci\/design\//, '') : null;
        if (prevCleanRule && unboundFigmaFiles.has(prevCleanRule)) {
          latestById.set(id, {
            ...prev,
            ruleFile: null,
            state: 'no-rule',
            matches: 0,
            differences: [],
            fixRounds: 0,
            needsHuman: false,
            reason: 'missing-rule',
            matchedRuleFile: undefined,
            note: undefined,
            excuse: null
          });
          pruned = true;
          continue;
        }
        const staleRule = Boolean(prev.ruleFile) && !matchedRuleIds.has(id);
        const staleNoRule = prev.state === 'no-rule' && !changedIds.has(id) && (Boolean(runOpts.forceAll) || !hasPriorBaselines);
        if (staleRule || staleNoRule) {
          latestById.delete(id);
          selectorById.delete(id);
          pruned = true;
        }
      }

      baselines = nextBaselines;
      saveBaselines(win, `${storageKey}:${win.location.pathname}`, baselines);

      if (dirty.length === 0) {
        if (pruned) options.onVerdicts([...latestById.values()], widths, { replace: true });
        return [...latestById.values()];
      }

      // Evaluate ruled components at every stated width ([narrow, wide]), NEVER assuming other widths match
      // just because no @media rule matched at the current viewport (vw/clamp/flex can still differ).
      const needsWarmFrames = isRealOrigin && dirty.some(d => d.match.rule !== null);
      const missingWidths = needsWarmFrames ? widths.filter(w => w !== liveMatchesWidth) : [];
      const frameByWidth = new Map<number, { doc: Document; live: LiveSnapshot }>();
      let frameBlocked = false;

      const updated: SpecComponent[] = [];
      await withMutedObserver(async () => {
        if (missingWidths.length > 0) {
          const sampleSelector = dirty.find(d => d.match.rule !== null)?.entry.selector;
          for (const w of missingWidths) {
            const fdoc = await getWarmFrameDoc(w, sampleSelector);
            if (fdoc) {
              frameByWidth.set(w, { doc: fdoc, live: liveSnapshot(fdoc) });
            } else {
              frameBlocked = true;
            }
          }
        }

        const checkedAt = new Date().toISOString();

        const evaluateAtWidth = async (
          targetLive: LiveSnapshot,
          targetEntry: ElementSnapshot,
          w: number,
          choice: DesignChoice,
          ruleFile: string,
          ambiguousRule: boolean,
          excuse: SpecComponent['excuse']
        ) => {
          const checkRes = await checkAgainst(targetLive, targetEntry, choice);
          if (!checkRes.ok) return { ok: false as const, message: checkRes.message };
          const builtSpec = readBuiltSpec(targetLive, targetEntry);
          const evaluated = evaluateSpecVerdict({
            ruleFile,
            ambiguousRule,
            design: checkRes.design,
            built: builtSpec,
            result: checkRes.result,
            stylesReadable: targetLive.snapshot.stylesReadable,
            excuse,
            width: w
          });
          return { ok: true as const, evaluated };
        };

        for (const item of dirty) {
          const { el, entry, id, match } = item;
          const prev = latestById.get(id);
          const displayName = displayNameForElement(el, entry, match.rule?.name, match.rule?.figmaComponent);

          if (!match.rule) {
            const reason: SpecVerdictReason = match.ambiguous ? 'ambiguous-rule' : 'missing-rule';
            const verdict: SpecComponent = {
              id,
              name: displayName,
              selector: entry.selector,
              page: pageUrl,
              ruleFile: null,
              state: 'no-rule',
              checkedAt,
              widthsChecked: [],
              matches: 0,
              differences: [],
              fixRounds: 0,
              needsHuman: false,
              reason,
              ...(match.ambiguous ? { note: SPEC_REASON_MESSAGES['ambiguous-rule'] } : {})
            };
            latestById.set(id, verdict);
            selectorById.set(id, entry.selector);
            updated.push(verdict);
            continue;
          }

          const ruleFile = `.luci/design/${match.rule.file}`;
          const choice: DesignChoice = {
            label: `${match.rule.name} (${match.rule.type})`,
            file: ruleFile,
            markdown: match.rule.markdown
          };
          const hasMq = mediaQueriesFor(el).length > 0;

          let combinedDiffs: SpecDifference[] = [];
          let totalMatches = 0;
          let finalState: SpecComponent['state'] = 'on-spec';
          const widthsChecked: number[] = [];
          let note: string | undefined;
          let verdictReason: SpecVerdictReason | undefined;

          // Synthetic about:blank documents cannot load hidden iframes of themselves; evaluate live directly,
          // and count a width as checked only when live actually matches that stated width.
          if (!isRealOrigin) {
            const liveEval = await evaluateAtWidth(
              live, entry, liveMatchesWidth ?? wideWidth, choice, ruleFile, match.ambiguous, prev?.excuse ?? null
            );
            if (!liveEval.ok) {
              const verdict: SpecComponent = {
                id,
                name: displayName,
                selector: entry.selector,
                page: pageUrl,
                ruleFile: null,
                state: 'no-rule',
                checkedAt,
                widthsChecked: [],
                matches: 0,
                differences: [],
                fixRounds: 0,
                needsHuman: false,
                reason: 'inconclusive',
                matchedRuleFile: ruleFile,
                note: liveEval.message
              };
              latestById.set(id, verdict);
              selectorById.set(id, entry.selector);
              updated.push(verdict);
              continue;
            }
            const ev = liveEval.evaluated;
            finalState = ev.state;
            totalMatches = ev.matches;
            combinedDiffs = [...ev.differences];
            verdictReason = ev.reason;
            if (finalState === 'no-rule' && ev.reason && ev.reason !== 'excused') {
              note = ev.reason === 'low-confidence-match' && !isFigmaRule(match.rule)
                ? "This element doesn't look like the saved rule."
                : SPEC_REASON_MESSAGES[ev.reason];
            }
            if (finalState !== 'no-rule' && liveMatchesWidth !== null) {
              widthsChecked.push(liveMatchesWidth);
            }
          } else {
            // Check ONLY the stated project widths [narrowWidth, wideWidth], never win.innerWidth.
            const seenDiffKey = new Set<string>();
            const uncheckedWidths: number[] = [];
            let checkedAny = false;
            let allNoRule = true;
            let firstErrMessage: string | undefined;
            let firstNoRuleReason: SpecVerdictReason | undefined;

            for (const w of widths) {
              let targetLive: LiveSnapshot | null = null;
              let targetEntry: ElementSnapshot | null = null;
              if (w === liveMatchesWidth) {
                targetLive = live;
                targetEntry = entry;
              } else {
                const frame = frameByWidth.get(w);
                if (frame) {
                  const frameEl = findBySelector(frame.doc, entry.selector);
                  const fe = frameEl ? frame.live.entryFor(frameEl) : null;
                  if (frameEl && fe) {
                    targetLive = frame.live;
                    targetEntry = fe;
                  }
                }
              }
              if (!targetLive || !targetEntry) {
                uncheckedWidths.push(w);
                continue;
              }

              const evalRes = await evaluateAtWidth(
                targetLive, targetEntry, w, choice, ruleFile, match.ambiguous, prev?.excuse ?? null
              );
              if (!evalRes.ok) {
                firstErrMessage ??= evalRes.message;
                uncheckedWidths.push(w);
                continue;
              }
              checkedAny = true;
              widthsChecked.push(w);
              const ev = evalRes.evaluated;
              if (ev.state !== 'no-rule') allNoRule = false;
              else firstNoRuleReason ??= ev.reason;
              totalMatches = Math.max(totalMatches, ev.matches);
              for (const d of ev.differences) {
                const k = `${d.part}|${d.state ?? ''}|${d.property}|${d.expected}|${d.actual}`;
                if (!seenDiffKey.has(k)) {
                  seenDiffKey.add(k);
                  combinedDiffs.push(d);
                }
              }
            }

            if (!checkedAny) {
              finalState = 'no-rule';
              if (firstErrMessage) {
                verdictReason = 'inconclusive';
                note = firstErrMessage;
              } else {
                verdictReason = 'width-not-checked';
                note = formatWidthNotCheckedNote(uncheckedWidths.length > 0 ? uncheckedWidths : widths);
              }
            } else if (allNoRule) {
              finalState = 'no-rule';
              verdictReason = firstNoRuleReason ?? 'missing-rule';
              if (verdictReason !== 'excused') {
                note = verdictReason === 'low-confidence-match' && !isFigmaRule(match.rule)
                  ? "This element doesn't look like the saved rule."
                  : SPEC_REASON_MESSAGES[verdictReason];
              }
            } else if (combinedDiffs.length > 0) {
              finalState = prev?.excuse && prev.excuse.reason.trim().length > 0 ? 'excused' : 'drift';
              if (finalState === 'excused') verdictReason = 'excused';
            } else {
              finalState = 'on-spec';
            }

            if (checkedAny && uncheckedWidths.length > 0) {
              note = formatWidthNotCheckedNote(uncheckedWidths);
            } else if (!checkedAny && frameBlocked && !firstErrMessage) {
              verdictReason = 'width-not-checked';
              note = formatWidthNotCheckedNote(uncheckedWidths.length > 0 ? uncheckedWidths : widths);
            }
          }

          widthsChecked.sort((a, b) => a - b);
          combinedDiffs = polishFigmaDifferences(combinedDiffs, match.rule);

          const verdict: SpecComponent = {
            id,
            name: displayName,
            selector: entry.selector,
            page: pageUrl,
            ruleFile: finalState === 'no-rule' && verdictReason !== 'width-not-checked' ? null : ruleFile,
            state: finalState,
            checkedAt,
            widthsChecked,
            matches: totalMatches,
            differences: combinedDiffs,
            fixRounds: finalState === 'on-spec' ? 0 : (prev?.fixRounds ?? 0),
            needsHuman: finalState === 'drift' ? Boolean(prev?.needsHuman) : false,
            lastBlockedAt: finalState === 'drift' ? (prev?.lastBlockedAt ?? null) : null,
            ...(verdictReason ? { reason: verdictReason } : {}),
            ...(finalState === 'no-rule' && verdictReason === 'low-confidence-match' ? { matchedRuleFile: ruleFile } : {}),
            ...(note ? { note } : {}),
            ...(finalState === 'excused' && prev?.excuse ? { excuse: prev.excuse } : {})
          };
          latestById.set(id, verdict);
          selectorById.set(id, entry.selector);
          updated.push(verdict);
        }
      });

      if (updated.length > 0 || pruned) {
        options.onVerdicts([...latestById.values()], widths, pruned ? { replace: true } : undefined);
      }
      return [...latestById.values()];
    } finally {
      running = false;
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        scheduleCheck();
      }
    }
  }

  function scheduleCheck(): void {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void evaluateBatch();
    }, debounceMs);
  }

  observer = new MutationObserver(mutations => {
    if (stopped || suppressingMutations) return;
    const meaningful = mutations.some(m => !isLuciMutation(m));
    if (!meaningful) return;
    if (warmFrameReady && warmFrame?.contentDocument && doc.head && mutations.some(m => doc.head!.contains(m.target))) {
      try { syncMirroredHeadStyles(warmFrame.contentDocument); } catch { /* ignore */ }
    }
    scheduleCheck();
  });

  if (doc.body) {
    observer.observe(doc.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'disabled', 'aria-disabled', 'data-state'],
      characterData: true
    });
  }
  if (doc.head) {
    observer.observe(doc.head, { subtree: true, childList: true, characterData: true, attributes: true });
  }

  const onSheetLoad = (e: Event) => {
    const t = e.target as Element | null;
    if (t && t.tagName === 'LINK') scheduleCheck();
  };
  doc.addEventListener('load', onSheetLoad, true);

  return {
    run: (runOpts) => evaluateBatch(runOpts),
    bindRule(selector: string, ruleFile: string) {
      explicitBindings.set(selector, ruleFile);
    },
    unbindRule(selector?: string, ruleFile?: string) {
      if (selector) explicitBindings.delete(selector);
      if (ruleFile) {
        const norm = ruleFile.replace(/^\.luci\/design\//, '');
        for (const [sel, bound] of Array.from(explicitBindings.entries())) {
          if (bound.replace(/^\.luci\/design\//, '') === norm) {
            explicitBindings.delete(sel);
          }
        }
      }
    },
    verdictForElement(el: Element): SpecComponent | null {
      for (const [id, sel] of selectorById.entries()) {
        try {
          if (el.matches(sel) || el.closest(sel) === el) {
            return latestById.get(id) ?? null;
          }
        } catch {
          // ignore invalid selectors
        }
      }
      return null;
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      observer?.disconnect();
      doc.removeEventListener('load', onSheetLoad, true);
      destroyWarmFrame();
    }
  };
}
