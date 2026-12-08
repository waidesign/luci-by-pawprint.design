/**
 * The DOM reader: builds the PageSnapshot every tool uses, from the live page. Runs in the browser
 * (both toolbar shells). Values come from getComputedStyle; authored values (var(), clamp(), em...)
 * come from the stylesheet rules that match each element, where the page lets us read them.
 */
import { normalizeFlowAlignment, plumbingOnly } from '@luci-dev/format/capture';
import {
  authoredValue,
  backgroundColorPart,
  collectRules,
  collectUntracedProperties,
  declared,
  declaredCustomProperties,
  declaredDetailed,
  matchRules,
  matchRulesChunked,
  resolveAuthoredValue,
  sheetsOf,
  specificity,
  topLevelParts,
  type AuthoredValueResult,
  type CascadeMatch,
  type CascadeState,
  type ContainerCondition,
  type DeclaredDetailedResult,
  type MatchRulesOptions
} from './cascade.js';
import { SNAPSHOT_PROPERTIES, type ElementSnapshot, type PageSnapshot, type SnapshotProperty } from './model.js';
import { implicitRole } from './naming.js';
import { isDocument, isShadowRoot, windowOf } from './realm.js';

export {
  authoredValue,
  backgroundColorPart,
  collectUntracedProperties,
  declared,
  declaredCustomProperties,
  declaredDetailed,
  matchRules,
  matchRulesChunked,
  resolveAuthoredValue,
  specificity,
  topLevelParts,
  type AuthoredValueResult,
  type CascadeMatch,
  type CascadeState,
  type ContainerCondition,
  type DeclaredDetailedResult,
  type MatchRulesOptions
};

/** Elements the toolbar adds to the page carry this attribute; the reader skips them. */
export const LUCI_UI_ATTRIBUTE = 'data-luci-ui';

const SKIP_TAGS = new Set(['script', 'style', 'link', 'meta', 'head', 'title', 'template', 'noscript', 'base', 'br', 'wbr']);
const INHERITED = new Set<SnapshotProperty>(['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'font-style', 'text-transform', 'color', 'fill', 'stroke']);
/** Not inherited, so with no declaration their value can only be the browser's default. */
const BOX_PROPERTIES: readonly SnapshotProperty[] = ['padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left'];

/** SVG shapes can be lines with no height (or width) and still paint. */
const SVG_SHAPE_TAGS = new Set(['path', 'circle', 'rect', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan']);

/**
 * Text an element renders itself. A shadow host's own text only shows through a slot, styled by the
 * slot's parent inside the shadow root, so it counts there instead.
 */
function ownText(el: Element): boolean {
  const nonEmpty = (n: Node) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '';
  if (!el.shadowRoot && Array.from(el.childNodes).some(nonEmpty)) return true;
  return Array.from(el.children).some(c => c.tagName === 'SLOT' && (c as HTMLSlotElement).assignedNodes({ flatten: true }).some(nonEmpty));
}

const CSS_WIDE = /^(inherit|initial|unset|revert|revert-layer)$/;

export type RuleCache = Map<Node, CSSStyleRule[]>;

/**
 * What the site wrote for some properties of one element (any properties, not only the snapshot's):
 * inline style, then the stylesheet rules of its own tree that match it at rest. Used for a
 * component's images, where a few properties of a few elements are read.
 */
export function authoredFor(el: Element, props: readonly string[], cache?: RuleCache): Record<string, string> {
  const root = el.getRootNode() as Document | ShadowRoot;
  let rules = cache?.get(root);
  if (!rules) {
    rules = [];
    collectRules(sheetsOf(root), rules, { allReadable: true }, windowOf(root));
    cache?.set(root, rules);
  }
  const matches: CascadeMatch[] = [];
  rules.forEach((rule, order) => {
    for (const part of rule.selectorText.split(/,(?![^(]*\))/).map(p => p.trim()).filter(Boolean)) {
      if (/::|:(hover|focus|focus-visible|focus-within|active|visited|target|checked)\b/.test(part)) continue;
      let hit = false;
      try { hit = el.matches(part); } catch { /* a selector this browser can't match */ }
      if (hit) matches.push({ style: rule.style, specificity: specificity(part), order });
    }
  });
  const out: Record<string, string> = {};
  for (const p of props) {
    const value = authoredValue(el, p, matches);
    if (value && !CSS_WIDE.test(value)) out[p] = value;
  }
  return out;
}

const looksHashed = (id: string) => /\d{3,}|[a-z]+[A-Z0-9][a-zA-Z0-9]{4,}|_[a-z0-9]{5,}$/i.test(id) && /\d/.test(id);

function selectorForInner(el: Element, root: Document | ShadowRoot): string {
  const unique = (sel: string) => {
    try { const found = root.querySelectorAll(sel); return found.length === 1 && found[0] === el; } catch { return false; }
  };
  if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && !looksHashed(el.id) && unique(`#${el.id}`)) return `#${el.id}`;
  const parts: string[] = [];
  let node: Element | null = el;
  while (node) {
    const tag = node.tagName.toLowerCase();
    const parent: Element | null = node.parentElement;
    const siblings = parent ? Array.from(parent.children).filter(c => c.tagName === node!.tagName) : [];
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    const candidate = parts.join(' > ');
    if (unique(candidate)) return candidate;
    if (node.id && /^[A-Za-z][\w-]*$/.test(node.id) && !looksHashed(node.id) && unique(`#${node.id} ${candidate}`)) return `#${node.id} ${candidate}`;
    node = parent;
  }
  return parts.join(' > ');
}

/** A selector that finds exactly this element in its tree, from tags and positions (not hashed classes). Chains shadow roots with >> (B-41). */
export function selectorFor(el: Element, root: Document | ShadowRoot): string {
  const elRoot = el.getRootNode();
  if (root !== elRoot && elRoot !== el.ownerDocument && 'host' in elRoot && elRoot.host) {
    const host = elRoot.host as Element;
    const hostSel = selectorFor(host, root);
    const innerSel = selectorForInner(el, elRoot as ShadowRoot);
    return `${hostSel} >> ${innerSel}`;
  }
  return selectorForInner(el, root);
}

/** Query selector traversing open shadow DOM boundaries split by '>>' (B-41). */
export function querySelectorDeep(root: Document | Element | ShadowRoot, selector: string): Element | null {
  if (!selector) return null;
  const parts = selector.split(/\s*>>\s*/);
  let cur: Element | Document | ShadowRoot = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim();
    if (!part) continue;
    const el = 'querySelector' in cur ? (cur as Document | Element | ShadowRoot).querySelector(part) : null;
    if (!el) return null;
    if (i < parts.length - 1) {
      if (!el.shadowRoot) return null;
      cur = el.shadowRoot;
    } else {
      return el;
    }
  }
  return null;
}

export interface SnapshotOptions {
  /** Also read inside open shadow roots (default true). */
  shadow?: boolean;
  /** Filled with the live element of each snapshot entry, by id (for the toolbar). */
  nodes?: Element[];
}

/** Read the page. Hidden elements are kept (marked not visible) so pickers can still name them. */
export function snapshotPage(doc: Document = document, options: SnapshotOptions = {}): PageSnapshot {
  const win = doc.defaultView ?? window;
  const state = { allReadable: true, order: 0 };
  const elements: ElementSnapshot[] = [];
  const rootStyle = win.getComputedStyle(doc.documentElement);
  const rootFontSize = parseFloat(rootStyle.fontSize) || 16;

  // Browser defaults for box properties, from a blank document (used when some sheets can't be read)
  const blank: { frame: HTMLIFrameElement | null } = { frame: null };
  const defaults = new Map<string, CSSStyleDeclaration>();
  const browserDefaultOf = (tag: string) => {
    if (!defaults.has(tag)) {
      if (!blank.frame) {
        blank.frame = doc.createElement('iframe');
        blank.frame.setAttribute(LUCI_UI_ATTRIBUTE, '');
        blank.frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
        doc.documentElement.appendChild(blank.frame);
      }
      const frameDoc = blank.frame.contentDocument!;
      const probe = frameDoc.createElement(tag);
      frameDoc.body.appendChild(probe);
      defaults.set(tag, frameDoc.defaultView!.getComputedStyle(probe));
    }
    return defaults.get(tag)!;
  };

  const walkTree = (root: Document | ShadowRoot, hostSelector: string | null, host: ElementSnapshot | null = null) => {
    const matches = matchRules(root, state);
    const visit = (el: Element, parent: ElementSnapshot | null, parentVisible: boolean) => {
      const tag = el.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) || el.hasAttribute(LUCI_UI_ATTRIBUTE)) return;
      const cs = win.getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const styles: ElementSnapshot['styles'] = {};
      for (const p of SNAPSHOT_PROPERTIES) styles[p] = normalizeFlowAlignment(p, cs.getPropertyValue(p).trim());
      if (tag === 'input' || tag === 'textarea') {
        try {
          const pcs = win.getComputedStyle(el, '::placeholder');
          const pc = pcs?.getPropertyValue('color')?.trim();
          if (pc && pc !== 'rgba(0, 0, 0, 0)' && pc !== 'transparent') styles['placeholder-color'] = pc;
        } catch {}
      }
      const own = matches.get(el) ?? [];
      const authored: ElementSnapshot['authored'] = {};
      const browserDefault: NonNullable<ElementSnapshot['browserDefault']> = {};
      const declared: NonNullable<ElementSnapshot['declared']> = {};
      for (const p of SNAPSHOT_PROPERTIES) {
        let value = authoredValue(el, p, own);
        if (value) declared[p] = true;
        if (value && /^(inherit|initial|unset|revert|revert-layer)$/.test(value)) value = null;
        // An inherited value comes from the nearest ancestor that set it
        if (!value && INHERITED.has(p) && parent && parent.styles[p] === styles[p]) value = parent.authored[p] ?? null;
        // Only Tailwind's --tw-* plumbing: still declared, but the computed value says it all (B-04)
        if (value && plumbingOnly(value)) value = null;
        if (value && value !== styles[p]) authored[p] = value;
        if (!value && BOX_PROPERTIES.includes(p) && !authoredValue(el, p, own)) {
          // No declaration: the value is the browser's, if every sheet could be read or it equals the blank-document default
          if (state.allReadable || normalizeFlowAlignment(p, browserDefaultOf(tag).getPropertyValue(p).trim()) === styles[p]) browserDefault[p] = true;
        }
      }
      const hasBox = SVG_SHAPE_TAGS.has(tag) ? box.width > 0 || box.height > 0 : box.width > 0 && box.height > 0;
      const isClippedSrOnly = (box.width <= 1 && box.height <= 1 && cs.overflow === 'hidden') ||
        cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clip === 'rect(0, 0, 0, 0)' ||
        cs.clipPath === 'inset(50%)' || cs.clipPath === 'inset(100%)';
      const visible = parentVisible && cs.display !== 'none' && cs.visibility === 'visible' && Number(cs.opacity) > 0 && hasBox && !isClippedSrOnly;
      const selector = selectorFor(el, root);
      const snapshot: ElementSnapshot = {
        id: elements.length,
        tag,
        role: el.getAttribute('role') ?? implicitRole(tag, { href: el.hasAttribute('href'), type: el.getAttribute('type') ?? undefined }),
        selector: hostSelector ? `${hostSelector} >> ${selector}` : selector,
        rect: { x: box.x + win.scrollX, y: box.y + win.scrollY, width: box.width, height: box.height },
        visible,
        hasText: ownText(el),
        inShadow: hostSelector !== null,
        ...(parent ?? host ? { parent: (parent ?? host)!.id } : {}),
        styles,
        authored,
        ...(Object.keys(browserDefault).length ? { browserDefault } : {}),
        ...(Object.keys(declared).length ? { declared } : {})
      };
      elements.push(snapshot);
      options.nodes?.push(el);
      // Children can show outside a zero-size box, and can override visibility; not past display:none or opacity 0
      const childrenCanShow = parentVisible && cs.display !== 'none' && Number(cs.opacity) > 0;
      for (const child of Array.from(el.children)) visit(child, snapshot, childrenCanShow);
      if (options.shadow !== false && el.shadowRoot) walkTree(el.shadowRoot, snapshot.selector, snapshot);
    };
    const top = isDocument(root) ? root.documentElement : null;
    if (top) visit(top, null, true);
    else for (const child of Array.from(root.children)) visit(child, null, true);
  };
  walkTree(doc, null);

  // Custom properties declared for the root element and body, resolved
  const names = new Set<string>();
  const rootRules: CSSStyleRule[] = [];
  collectRules(sheetsOf(doc), rootRules, { allReadable: true }, windowOf(doc));
  for (const rule of rootRules) {
    if (!rule.selectorText.split(',').some(s => {
      try {
        const sel = s.trim();
        return doc.documentElement.matches(sel) || (doc.body ? doc.body.matches(sel) : false);
      } catch {
        return false;
      }
    })) continue;
    for (const name of Array.from(rule.style)) if (name.startsWith('--')) names.add(name);
  }
  for (const name of Array.from(doc.documentElement.style)) if (name.startsWith('--')) names.add(name);
  if (doc.body) {
    for (const name of Array.from(doc.body.style)) if (name.startsWith('--')) names.add(name);
  }

  // Also collect any var(--name) seen in any element's authored styles
  for (const el of elements) {
    for (const val of Object.values(el.authored)) {
      if (!val) continue;
      for (const m of val.matchAll(/var\(\s*(--[\w-]+)/g)) {
        if (m[1]) names.add(m[1]);
      }
    }
  }

  const bodyStyle = doc.body ? win.getComputedStyle(doc.body) : null;
  const customProperties: Record<string, string> = {};
  for (const name of [...names].sort()) {
    const value = (rootStyle.getPropertyValue(name) || (bodyStyle?.getPropertyValue(name) ?? '')).trim();
    if (value) customProperties[name] = value;
  }

  blank.frame?.remove();
  return { url: doc.location?.href ?? '', rootFontSize, customProperties, elements, stylesReadable: state.allReadable };
}
