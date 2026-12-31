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
 * - Reports when every finished check started, for the On spec gate: a check counts for an agent's edit only
 *   once that file was hot reloaded, or 2 seconds after the edit. After a page load a checked component that
 *   isn't there yet counts as gone only 2 seconds later.
 */
import {
  BLINK_HOT_RELOAD_WAIT_MS,
  BLINK_RECORDS_POLL_MS,
  DEFAULT_SPEC_WIDTHS,
  SPEC_REASON_MESSAGES,
  evaluateSpecVerdict,
  formatWidthNotCheckedNote,
  isTextFileEdit,
  readComponentFile,
  type BlinkRecordsResponse,
  type ComponentSpec,
  type SpecComponent,
  type SpecDifference,
  type SpecVerdictReason
} from '@luci-dev/format/capture';
import { componentType } from '../component.js';
import { LUCI_UI_ATTRIBUTE, selectorFor } from '../dom.js';
import type { ElementSnapshot } from '../model.js';
import { pageComponents } from '../page.js';
import { LUCI_FRAME_NAME, mediaQueriesFor } from '../responsive.js';
import { HMR_TIMESTAMP_QUERY_RE, normalizeBlinkSheetFile } from './blinkWatcher.js';
import { openOtherTabs } from './otherTabs.js';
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
  /** Capture scope when known ('component', 'section', 'system', etc.). */
  scope?: string;
  name: string;
  type: string;
  selector?: string;
  markdown: string;
  origin?: 'capture' | 'figma' | 'manual' | 'update-rule' | 'authored';
  figmaStatus?: 'matched' | 'unmatched' | 'waiting-for-build' | 'skipped' | 'orphaned';
  figmaSelector?: string;
  figmaComponent?: string;
  variantBindings?: readonly { fileKey: string; nodeId: string; selector: string }[];
  unconfirmedTokens?: readonly string[];
}

export interface SpecWatcherOptions {
  doc?: Document;
  /** Load saved component rule files (.luci/design/*.design.md). */
  loadRules: () => Promise<SpecRuleFile[]>;
  /** Current known verdicts / bindings from `.luci/local/on-spec.json`. */
  existingVerdicts?: () => SpecComponent[];
  /** Invoked whenever changed components are evaluated. */
  /**
   * The results of the checked screen (`page`, a pathname) only: another tab may know newer ones of its own.
   * `keep` names saved components this tab doesn't show and another open tab still does.
   */
  onVerdicts: (verdicts: SpecComponent[], widths: number[], meta: { replace?: boolean; keep?: string[]; page: string; lastCheckedAt: string }) => void;
  /** A check started or ended. */
  onChecking?: (checking: boolean) => void;
  /** Invoked when a check finished and changed no verdict, with the time it started. */
  onChecked?: (lastCheckedAt: string) => void;
  /** The agent's edit records, null without edit tracking, or undefined while that isn't known yet. */
  getEditRecords?: () => Promise<BlinkRecordsResponse | null | undefined>;
  /** How often to ask for new edit records (default 400ms). */
  recordPollMs?: number;
  /** How long an edited file may take to hot reload (default 2s). */
  hotReloadWaitMs?: number;
  /** The project's folder, to match hot reloaded files with edited ones. */
  projectDir?: string;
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

function readRuleResponsiveWidths(markdown: string): number[] | null {
  const resp = /##\s+Responsive\b([\s\S]*?)(?:\n##\s|$)/i.exec(markdown)?.[1];
  if (!resp) return null;
  const widths = new Set<number>();
  const addWidth = (raw: string) => {
    const n = Number(raw);
    if (n >= 320 && n <= 2560) widths.add(n);
  };
  for (const rawLine of resp.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // Table column widths: only the header row ("| Part | Property | 375px | 1280px |"), never table body values
    if (/^\|\s*(?:Part|Place)\s*\|\s*Property\s*\|/i.test(line)) {
      const cols = line.split('|').map(c => c.trim()).filter(Boolean).slice(2);
      for (const col of cols) {
        const m = /^(\d{3,4})px$/i.exec(col);
        if (m?.[1]) addWidth(m[1]);
      }
      break;
    }
    // Figma frame note: "- Checked at 1440px (this width came from the Figma frame)."
    const figmaNote = /^-\s*Checked at\s+(\d{3,4})px\b.*\bFigma frame\b/i.exec(line);
    if (figmaNote?.[1]) {
      addWidth(figmaNote[1]);
      break;
    }
    // Multi-width rule without responsive differences: "- Nothing in it changes at 375px and 1280px."
    if (/^-\s*Nothing in it changes at\s+/i.test(line)) {
      for (const m of line.matchAll(/\b(\d{3,4})px\b/g)) addWidth(m[1]!);
      break;
    }
  }
  const sorted = [...widths].sort((a, b) => a - b);
  return sorted.length >= 1 ? sorted : null;
}

function readBaselineSystemWidths(rules: readonly SpecRuleFile[]): number[] | null {
  const baselineRules = rules.filter(r => r.scope === 'system' || r.file.includes('.system.') || /^project\.system\./.test(r.file));
  const widths = new Set<number>();
  for (const r of baselineRules) {
    for (const w of readRuleResponsiveWidths(r.markdown) ?? []) widths.add(w);
  }
  const sorted = [...widths].sort((a, b) => a - b);
  return sorted.length >= 1 ? sorted : null;
}

/** Extract stated check widths for one rule: its own ## Responsive section first, then baseline system breakpoints, else [375, 1440]. */
export function extractRuleWidths(rule: SpecRuleFile, baselineFallback?: readonly number[] | null): number[] {
  const own = readRuleResponsiveWidths(rule.markdown);
  if (own) return own;
  if (baselineFallback && baselineFallback.length >= 1) return [...baselineFallback];
  return [DEFAULT_SPEC_WIDTHS[0], DEFAULT_SPEC_WIDTHS[1]];
}

/** Extract breakpoint widths: baseline system files first if stored, then rule ## Responsive sections, else [375, 1440]. */
export function extractProjectWidths(rules: readonly SpecRuleFile[]): number[] {
  const baseline = readBaselineSystemWidths(rules);
  if (baseline) return baseline;
  const widths = new Set<number>();
  for (const r of rules) {
    for (const w of readRuleResponsiveWidths(r.markdown) ?? []) widths.add(w);
  }
  const sorted = [...widths].sort((a, b) => a - b);
  if (sorted.length >= 2) return [sorted[0]!, sorted[sorted.length - 1]!];
  if (sorted.length === 1) return sorted;
  return [DEFAULT_SPEC_WIDTHS[0], DEFAULT_SPEC_WIDTHS[1]];
}

const LANDMARK_LABELS: Record<string, string> = {
  header: 'Header',
  footer: 'Footer',
  nav: 'Navigation',
  main: 'Main',
  aside: 'Sidebar'
};

const looksLikeSelector = (value: string): boolean => /^[.#\[]|[>+~:]|\s/.test(value.trim());

/**
 * Clean human-readable label for a live component in On spec lists and Spec reports.
 * Order: component name (data-component, React/Vue root, non-selector Figma component),
 * then rule name, then aria-label / landmark / heading / text, then CSS selector.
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
  const cleanFigmaComp = figmaComponent?.trim();
  if (cleanFigmaComp && !looksLikeSelector(cleanFigmaComp)) return cleanFigmaComp;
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
  return entry.selector || componentType(entry);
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

/** Stable element identity chosen by "Point at it" (prefers component name, data attribute, id, or semantic class over nth-of-type). */
export interface StableElementMatch {
  selector?: string;
  component?: string;
}

const PRIORITY_DATA_ATTRS = [
  'data-component',
  'data-testid',
  'data-test-id',
  'data-slot',
  'data-qa',
  'data-cy',
  'data-name',
  'data-section',
  'data-part',
  'data-id'
] as const;

const IGNORED_DATA_ATTR_RE = /^data-(?:luci-|state$|open$|active$|selected$|checked$|disabled$|expanded$|orientation$|side$|align$|index$|row$|col$|key$|radix-|headlessui-|reactid$|v-)/i;

const UTILITY_CLASS_WORDS = new Set([
  'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'table', 'contents',
  'hidden', 'visible', 'invisible', 'collapse', 'static', 'fixed', 'absolute', 'relative', 'sticky',
  'isolate', 'truncate', 'antialiased', 'subpixel-antialiased', 'italic', 'not-italic', 'underline',
  'overline', 'line-through', 'no-underline', 'uppercase', 'lowercase', 'capitalize', 'normal-case',
  'sr-only', 'not-sr-only', 'container', 'prose', 'group', 'peer', 'grow', 'shrink', 'border',
  'rounded', 'shadow', 'ring', 'outline', 'transition', 'transform', 'filter', 'blur', 'invert',
  'sepia', 'grayscale', 'resize', 'clearfix'
]);

const UTILITY_CLASS_PREFIX_RE = /^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|w|h|size|min-w|max-w|min-h|max-h|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|start|end|basis|z|order|col-span|col-start|col-end|row-span|row-start|row-end|auto-cols|auto-rows|items|justify|content|self|place|float|clear|object|overflow|overscroll|aspect|columns|font|text|leading|tracking|align|whitespace|break|hyphens|indent|decoration|underline-offset|list|line-clamp|bg|from|via|to|divide|outline|ring|opacity|mix-blend|bg-blend|blur|brightness|contrast|drop-shadow|grayscale|hue-rotate|invert|saturate|sepia|backdrop|transition|duration|ease|delay|animate|scale|rotate|translate|skew|origin|accent|appearance|cursor|caret|scroll|snap|touch|select|will-change|fill|stroke)-/;

const UTILITY_AMBIGUOUS_PREFIX_RE = /^(?:flex-(?:row|col|wrap|nowrap|1|auto|initial|none|grow|shrink)|grid-(?:cols|rows|flow)-|box-(?:border|content)|(?:border|shadow)-(?:0|2|4|8|x|y|t|r|b|l|s|e|none|sm|md|lg|xl|2xl|inner|solid|dashed|dotted|double|hidden|collapse|separate|spacing|transparent|current|inherit|black|white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-|$)|rounded-(?:none|sm|md|lg|xl|2xl|3xl|full|t|r|b|l|tl|tr|br|bl|s|e|ss|se|ee|es)(?:-|$))/;

const LANDMARK_TAGS = new Set(['header', 'footer', 'nav', 'main', 'aside']);
const GENERIC_CONTAINER_TAGS = new Set(['div', 'span']);

function looksHashedToken(value: string): boolean {
  if (/^(?:css|sc|emotion|svelte|astro|jsx|styled)-[a-z0-9_-]+$/i.test(value)) {
    return true;
  }
  if (/^[0-9a-f]{7,}$/i.test(value)) return true;
  // CSS-module suffixes like Card_root__a1b2c or foo_bar_a1b2c (not BEM block__element like metrics-section__intro)
  const dunderAt = value.lastIndexOf('__');
  if (dunderAt > 0) {
    const tail = value.slice(dunderAt + 2);
    const hasDigitOrMixed = /\d/.test(tail) || (/[a-z]/.test(tail) && /[A-Z]/.test(tail));
    const headLooksCssModule = /^[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+$/.test(value.slice(0, dunderAt));
    if (tail.length >= 4 && (hasDigitOrMixed || headLooksCssModule)) return true;
    return false;
  }
  if (/_(?=[A-Za-z0-9]{5,}$)(?=.*\d|.*[A-Z].*[a-z])[A-Za-z0-9]{5,}$/.test(value)) {
    return true;
  }
  return /\d{3,}|[a-z]+[A-Z0-9][a-zA-Z0-9]{4,}/.test(value) && /\d/.test(value);
}

function isSemanticClass(cls: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(cls)) return false;
  if (looksHashedToken(cls)) return false;
  if (UTILITY_CLASS_WORDS.has(cls)) return false;
  if (UTILITY_CLASS_PREFIX_RE.test(cls)) return false;
  if (UTILITY_AMBIGUOUS_PREFIX_RE.test(cls)) return false;
  return true;
}

function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function queryMatches(root: Document | ShadowRoot, selector: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function collectStableDataSelectors(el: Element): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addAttr = (name: string) => {
    if (seen.has(name) || IGNORED_DATA_ATTR_RE.test(name)) return;
    const raw = el.getAttribute(name);
    if (!raw) return;
    const val = raw.trim();
    if (!val || val.length > 80 || /[\r\n]/.test(val)) return;
    if (looksHashedToken(val) && name !== 'data-component') return;
    seen.add(name);
    out.push(`[${name}="${escapeCssAttrValue(val)}"]`);
  };
  for (const attr of PRIORITY_DATA_ATTRS) addAttr(attr);
  for (const attr of Array.from(el.attributes)) {
    if (attr.name.startsWith('data-')) addAttr(attr.name);
  }
  return out;
}

function stableAncestorTokens(el: Element, root: Document | ShadowRoot): string[] {
  const tokens: string[] = [];
  let cur: Element | null = el.parentElement;
  let steps = 0;
  while (cur && steps++ < 6) {
    const tag = cur.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') break;
    if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && !looksHashedToken(cur.id)) {
      const idSel = `#${cur.id}`;
      if (queryMatches(root, idSel).length === 1) tokens.push(idSel);
    }
    const dataSels = collectStableDataSelectors(cur);
    if (dataSels.length > 0) tokens.push(dataSels[0]!);
    const semClasses = Array.from(cur.classList).filter(isSemanticClass);
    if (semClasses.length > 0) tokens.push(`.${semClasses[0]}`);
    if (LANDMARK_TAGS.has(tag) && queryMatches(root, tag).length === 1) {
      tokens.push(tag);
    }
    cur = cur.parentElement;
  }
  return [...new Set(tokens)];
}

function stableSelectorInner(
  el: Element,
  root: Document | ShadowRoot,
  opts: { allowAncestorTag: boolean; componentName?: string }
): { selector?: string; isStable: boolean } {
  const isUnique = (sel: string) => {
    const found = queryMatches(root, sel);
    return found.length === 1 && found[0] === el;
  };
  const ancestors = stableAncestorTokens(el, root);

  // 1. Stable data-* attributes (unique first, then narrowed/repeated)
  const dataSels = collectStableDataSelectors(el);
  let fallbackDataSel: string | undefined;
  for (const sel of dataSels) {
    const found = queryMatches(root, sel);
    if (!found.includes(el)) continue;
    if (found.length === 1) return { selector: sel, isStable: true };
    if (!fallbackDataSel) {
      let best = sel;
      let bestCount = found.length;
      for (const anc of ancestors) {
        const scoped = `${anc} ${sel}`;
        const scopedFound = queryMatches(root, scoped);
        if (scopedFound.includes(el) && scopedFound.length < bestCount) {
          best = scoped;
          bestCount = scopedFound.length;
          if (bestCount === 1) break;
        }
      }
      fallbackDataSel = best;
    }
  }

  // 2. Stable non-hashed #id
  if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && !looksHashedToken(el.id) && isUnique(`#${el.id}`)) {
    return { selector: `#${el.id}`, isStable: true };
  }

  // 3. Repeated/scoped stable data-* attribute (e.g. [data-component="MetricCard"] or [data-slot="card"])
  if (fallbackDataSel) {
    return { selector: fallbackDataSel, isStable: true };
  }

  // 4. Semantic CSS class(es)
  const classes = Array.from(el.classList).filter(isSemanticClass);
  const tag = el.tagName.toLowerCase();
  if (classes.length > 0) {
    const normComp = opts.componentName ? normalizeName(opts.componentName).replace(/\s+/g, '') : '';
    const isModifier = (cls: string) => cls.includes('--');
    const matchesAllCopies = (cls: string) => {
      const m = queryMatches(root, `.${cls}`);
      return m.length > 1 && m.includes(el);
    };
    if (opts.componentName) {
      const sharedNonModifiers = classes.filter(c => !isModifier(c) && matchesAllCopies(c));
      if (sharedNonModifiers.length > 0) {
        const compMatch = normComp
          ? sharedNonModifiers.find(c => normalizeName(c).replace(/\s+/g, '') === normComp)
          : undefined;
        return { selector: `.${compMatch ?? sharedNonModifiers[0]}`, isStable: true };
      }
    }

    const preferredOrder = [
      ...classes.filter(c => !isModifier(c)),
      ...classes.filter(isModifier)
    ];
    for (const cls of preferredOrder) {
      if (isUnique(`.${cls}`)) return { selector: `.${cls}`, isStable: true };
    }
    if (preferredOrder.length >= 2) {
      const combo = `.${preferredOrder[0]}.${preferredOrder[1]}`;
      if (isUnique(combo)) return { selector: combo, isStable: true };
    }
    for (const cls of preferredOrder) {
      if (isUnique(`${tag}.${cls}`)) return { selector: `${tag}.${cls}`, isStable: true };
    }
    const base = `.${preferredOrder[0]}`;
    const baseFound = queryMatches(root, base);
    if (baseFound.includes(el)) {
      let best = base;
      let bestCount = baseFound.length;
      for (const anc of ancestors) {
        const scoped = `${anc} ${base}`;
        const scopedFound = queryMatches(root, scoped);
        if (scopedFound.includes(el) && scopedFound.length < bestCount) {
          best = scoped;
          bestCount = scopedFound.length;
          if (bestCount === 1) break;
        }
      }
      return { selector: best, isStable: true };
    }
  }

  // 5. Unique non-generic tag under a stable ancestor (e.g. #hero > button, .plan > h2)
  if (opts.allowAncestorTag && !GENERIC_CONTAINER_TAGS.has(tag)) {
    for (const anc of ancestors) {
      const direct = `${anc} > ${tag}`;
      if (isUnique(direct)) return { selector: direct, isStable: true };
      const desc = `${anc} ${tag}`;
      if (isUnique(desc)) return { selector: desc, isStable: true };
    }
  }

  return { isStable: false };
}

/**
 * Pick a stable match for "Point at it": prefers a component name (data-component or React/Vue root),
 * stable data attribute, id, or semantic class; falls back to positional nth-of-type only as a last resort.
 */
export function stableMatchForElement(
  el: Element,
  root: Document | ShadowRoot = el.ownerDocument
): StableElementMatch {
  const dataComp = el.getAttribute('data-component')?.trim() || undefined;
  const fwName = readNearestFrameworkComponentName(el)[0]?.trim() || undefined;
  const component = dataComp || fwName;

  const elRoot = el.getRootNode();
  if (root !== elRoot && elRoot !== el.ownerDocument && 'host' in elRoot && elRoot.host) {
    const host = elRoot.host as Element;
    const hostMatch = stableMatchForElement(host, root);
    const innerSel = stableSelectorInner(el, elRoot as ShadowRoot, { allowAncestorTag: !component, componentName: component });
    if (innerSel.isStable && innerSel.selector) {
      const hostPart = hostMatch.selector ?? selectorFor(host, root);
      return {
        ...(component ? { component } : {}),
        selector: `${hostPart} >> ${innerSel.selector}`
      };
    }
    if (component) return { component };
    return { selector: selectorFor(el, root) };
  }

  const selRes = stableSelectorInner(el, root, { allowAncestorTag: !component, componentName: component });
  if (selRes.isStable && selRes.selector) {
    return {
      ...(component ? { component } : {}),
      selector: selRes.selector
    };
  }
  if (component) {
    return { component };
  }
  return { selector: selectorFor(el, root) };
}

/** Return the most stable CSS selector for an element, falling back to selectorFor only as a last resort. */
export function stableSelectorFor(
  el: Element,
  root: Document | ShadowRoot = el.ownerDocument
): string {
  return stableMatchForElement(el, root).selector ?? selectorFor(el, root);
}

/**
 * Unambiguously match a live DOM element to a saved component rule (Approved Question 4 + Brief 02):
 * 1. Explicit binding from a previous check/verdict on this route.
 * 2. Unique frontmatter or confirmed Figma selector match.
 * 3. Figma component binding (data-component / aria-label / framework component name) + capture name match.
 * 4. Unique component-name match (if multiple rules share the name -> ambiguous -> No rule).
 * Rules whose Figma layer is orphaned, unmatched, waiting-for-build, or skipped stay "No rule".
 */
const isComponentScopeRule = (r: SpecRuleFile): boolean =>
  r.scope !== 'section' &&
  r.scope !== 'system' &&
  !r.file.includes('.collection.') &&
  !r.file.includes('.section.') &&
  !r.file.includes('.system.');

export function matchRuleForElement(
  el: Element,
  entry: ElementSnapshot,
  rules: readonly SpecRuleFile[],
  explicitBindings: ReadonlyMap<string, string>
): MatchedRule {
  const componentRules = rules.filter(isComponentScopeRule);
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

/** A page that isn't drawn (another tab in front, a covered or minimised window) never gets its frames. */
const FRAMES_CAP_MS = 250;

const waitFrames = (win: Window, n = 2) => new Promise<void>(resolve => {
  if (win.document.visibilityState === 'hidden') {
    // No frame will come, and browsers hold timers back here for a second or more: a message isn't held back
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
    return;
  }
  const step = (left: number) => (left ? win.requestAnimationFrame(() => step(left - 1)) : resolve());
  step(n);
  setTimeout(resolve, FRAMES_CAP_MS);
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
  let evaluatingComponents = false;
  /** The page changed while its components were evaluated. */
  let changedDuringCheck = false;
  /** The next check only follows up on such a change. */
  let followUpNext = false;
  let observer: MutationObserver | null = null;

  const noteChangesDuringCheck = (mutations: readonly MutationRecord[]) => {
    if (mutations.some(m => !isLuciMutation(m))) changedDuringCheck = true;
  };

  /**
   * While components are evaluated, page changes only ask for one more check after this one. Luci's own
   * (`readComponentStates` toggles inline `style`/`disabled`) are left out by `withoutOwnMutations`.
   */
  async function whileEvaluating<T>(fn: () => Promise<T>): Promise<T> {
    evaluatingComponents = true;
    try {
      return await fn();
    } finally {
      noteChangesDuringCheck(observer?.takeRecords() ?? []);
      evaluatingComponents = false;
    }
  }

  /** Runs `probe`, which changes the page and puts it back before it first waits, without noticing that. */
  function withoutOwnMutations<T>(probe: () => T): T {
    noteChangesDuringCheck(observer?.takeRecords() ?? []);
    try {
      return probe();
    } finally {
      observer?.takeRecords();
    }
  }

  // ---- Which agent edits a check counts for ---------------------------------------------------
  const recordPollMs = options.recordPollMs ?? BLINK_RECORDS_POLL_MS;
  const hotReloadWaitMs = options.hotReloadWaitMs ?? BLINK_HOT_RELOAD_WAIT_MS;
  const timeOrigin = win.performance.timeOrigin;
  /**
   * Finished edits: `at` is the edit's record, `written` when its file was written (the record's time when unknown).
   * Only a hot reload after `written` shows this edit.
   */
  let edits: { file: string; at: number; written: number }[] = [];
  /** When each file was last asked for again from the dev server (Vite adds `?t=`), and when it arrived. */
  const reloads = new Map<string, { asked: number; arrived: number }>();
  /** When `edits` was last read; 0 while Luci doesn't know them. */
  let editsReadAt = 0;
  let countedThrough: number | null = null;
  const watchedFrom = Date.now();
  /** The screen last seen, and when the page changed to it without a reload; 0 before the first such change. */
  let screenPath = win.location.pathname;
  let screenSince = 0;
  /** The last check missed a component that may still come. */
  let contentMissing = false;
  /** The components that check left alone for that. */
  let notYetThere = new Set<string>();

  // ---- Other open tabs of the same screen -----------------------------------------------------
  /** `rows` are the components a tab shows or still waits for; null before its first check. */
  interface TabAnswer { rows: { id: string; ruleFile: string }[] | null; countedThrough: number }
  const otherTabs = openOtherTabs<TabAnswer>(win, `${storageKey}.tabs`, page => {
    if (stopped || page !== win.location.pathname) return null;
    if (countedThrough === null) return { rows: null, countedThrough: 0 };
    const rows = [...latestById.values()].flatMap(v =>
      v.ruleFile && v.id.endsWith(`::${page}`) && (notYetThere.has(v.id) || findBySelector(doc, v.selector)) ? [{ id: v.id, ruleFile: v.ruleFile }] : []
    );
    return { rows, countedThrough };
  });
  /** Saved components only another tab shows, as of the last check. */
  let shownElsewhere = new Set<string>();
  /** The last check counted less because another tab that shows a component had not checked yet. */
  let waitsForTab = false;
  let askedTabsAt = 0;
  let tabMisses = 0;

  /** Look again once the other tab is closed or no longer shows its component, or has caught up. */
  const otherTabsChanged = async (): Promise<boolean> => {
    if ((shownElsewhere.size === 0 && !waitsForTab) || Date.now() - askedTabsAt < hotReloadWaitMs) return false;
    askedTabsAt = Date.now();
    const answers = await otherTabs.ask(win.location.pathname);
    if (answers.some(a => a.rows === null)) return false;
    const shown = new Set(answers.flatMap(a => a.rows ?? []).map(r => r.id));
    if ([...shownElsewhere].every(id => shown.has(id))) {
      tabMisses = 0;
      return waitsForTab && answers.every(a => a.countedThrough >= (countedThrough ?? 0));
    }
    // A tab that reloads can't answer for a moment
    return answers.length > 0 || ++tabMisses > 1;
  };
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  const noteReloads = (entries: readonly PerformanceEntry[]) => {
    for (const entry of entries) {
      if (!HMR_TIMESTAMP_QUERY_RE.test(entry.name)) continue;
      const file = normalizeBlinkSheetFile(entry.name, { origin: win.location.origin, projectDir: options.projectDir });
      if (file) reloads.set(file, { asked: timeOrigin + entry.startTime, arrived: timeOrigin + (entry as PerformanceResourceTiming).responseEnd });
    }
  };
  let reloadObserver: PerformanceObserver | null = null;
  if (options.getEditRecords && typeof PerformanceObserver !== 'undefined') {
    try {
      reloadObserver = new PerformanceObserver(list => noteReloads(list.getEntries()));
      reloadObserver.observe({ type: 'resource', buffered: true });
    } catch {
      reloadObserver = null;
    }
  }

  const refreshEdits = async (): Promise<void> => {
    const askedAt = Date.now();
    const res = options.getEditRecords ? await options.getEditRecords().catch(() => undefined) : null;
    if (res === undefined) return;
    const records = res?.records ?? [];
    // The server also answers with an empty list when it can't read the records just now
    if (res && records.length === 0 && edits.length > 0) return;
    editsReadAt = askedAt;
    edits = records.flatMap(r =>
      r.phase === 'post' && r.file && !isTextFileEdit(r) ? [{ file: r.file, at: r.serverAt, written: Math.min(r.writtenAt ?? r.serverAt, r.serverAt) }] : []
    );
  };

  /** True when a check that starts at `time` sees this edit, as far as Luci can tell. */
  const isOnPage = (edit: { at: number; file: string; written: number }, time: number): boolean => {
    if (time >= edit.at + hotReloadWaitMs) return true;
    const reload = reloads.get(edit.file);
    return [{ asked: timeOrigin, arrived: timeOrigin }, ...(reload ? [reload] : [])]
      .some(r => r.asked >= edit.written && time >= r.arrived + debounceMs);
  };

  /**
   * The time a check counts from: its start, or just before the first edit that may not be on the page yet.
   * Never later than the last time the edits were read: there may be one Luci doesn't know of.
   */
  const countsFrom = (startedAt: number): number => {
    noteReloads(reloadObserver?.takeRecords() ?? []);
    return Math.min(startedAt, editsReadAt, ...edits.filter(e => e.at <= startedAt && !isOnPage(e, startedAt)).map(e => e.at - 1));
  };

  const noteScreen = (): void => {
    if (win.location.pathname === screenPath) return;
    screenPath = win.location.pathname;
    screenSince = Date.now();
  };

  /**
   * After a page load its content may come late: until 2 seconds after it, a component that isn't there may
   * still come. A page that takes long to load gets 2 seconds for that. A change of screen without a reload
   * counts like a page load.
   */
  const contentMayCome = (time: number): boolean => {
    // It only matters for a recorded edit: with none, or without edit tracking, it is gone at once
    if (!options.getEditRecords || (editsReadAt > 0 && !edits.some(e => e.at <= time))) return false;
    const [navigation] = win.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    const loadedAt = navigation?.loadEventEnd ? timeOrigin + navigation.loadEventEnd : Infinity;
    noteScreen();
    return time < Math.max(Math.min(loadedAt, watchedFrom + hotReloadWaitMs), screenSince) + hotReloadWaitMs;
  };

  /** Check again for an edit that no check counts for yet, also when the page itself didn't change. */
  const pollEdits = async (): Promise<void> => {
    pollTimer = null;
    await refreshEdits();
    if (stopped) return;
    noteScreen();
    if (!running && await otherTabsChanged() && !running && !stopped) void evaluateBatch();
    if (stopped) return;
    if (!running && contentMissing) {
      if (!contentMayCome(Date.now())) void evaluateBatch();
    } else if (!running && countedThrough !== null) {
      noteReloads(reloadObserver?.takeRecords() ?? []);
      const waiting = edits.filter(e => e.at > countedThrough!);
      if (waiting.length > 0 && waiting.every(e => isOnPage(e, Date.now()))) void evaluateBatch();
    }
    pollTimer = setTimeout(() => void pollEdits(), recordPollMs);
  };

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

  async function evaluateBatch(runOpts: { forceAll?: boolean; followUp?: boolean } = {}): Promise<SpecComponent[]> {
    if (stopped) return [];
    if (running) {
      rerunRequested = true;
      return [...latestById.values()];
    }
    running = true;
    options.onChecking?.(true);
    changedDuringCheck = false;
    try {
      const rules = await options.loadRules();
      const baselineWidths = readBaselineSystemWidths(rules);
      const projectWidths = extractProjectWidths(rules);
      const existing = options.existingVerdicts?.() ?? [];
      for (const prev of existing) {
        const own = latestById.get(prev.id);
        // A newer saved drift replaced or outlived this page's own result: take it over, so it is checked again
        if (!own || (prev.state === 'drift' && own.state !== 'drift' && Date.parse(prev.checkedAt) > Date.parse(own.checkedAt))) {
          latestById.set(prev.id, prev);
          selectorById.set(prev.id, prev.selector);
        }
      }

      const startedAt = Date.now();
      const live = liveSnapshot(doc);
      const pageUrl = win.location.href;
      const pagePath = (() => { try { return new URL(pageUrl).pathname; } catch { return '/'; } })();
      const curWidth = Math.round(win.innerWidth || 0);
      const isRealOrigin = win.location.protocol === 'http:' || win.location.protocol === 'https:';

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
        if (!isComponentScopeRule(rule)) continue;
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
      const dirty: { el: Element; entry: ElementSnapshot; id: string; match: MatchedRule; ruleWidths: number[] }[] = [];
      const matchedRuleIds = new Set<string>();
      const matchedEls = new Set<Element>();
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
        if (match.rule !== null) {
          matchedRuleIds.add(id);
          matchedEls.add(el);
        }
        if (changed) changedIds.add(id);

        // Only evaluate elements that match a saved rule, genuinely changed on the page, or hit an ambiguous rule collision.
        // Never dump every untouched element on the page as "No rule" on initial load or Re-check.
        const shouldCheck =
          (match.rule !== null && (Boolean(runOpts.forceAll) || changed || prevVerdict?.state === 'drift' || prevVerdict?.state === 'no-rule' || isFirstRun)) ||
          changed ||
          match.ambiguous;

        if (shouldCheck) {
          const ruleWidths = match.rule ? extractRuleWidths(match.rule, baselineWidths) : [];
          dirty.push({ el, entry, id, match, ruleWidths });
        }
      }

      // Prune stale entries on the current page whose element vanished,
      // or transition removed/orphaned/unbound rules into visible "No rule" rows (kept while on the page).
      let pruned = false;
      const mayCome = contentMayCome(startedAt);
      notYetThere = new Set<string>();
      const ruleFiles = new Set(rules.map(r => r.file));
      const turnedNoRule = new Set<string>();
      const unboundFigmaFiles = new Set(
        rules.filter(r => isUnboundFigmaRule(r)).map(r => r.file)
      );
      /** The rule of each saved component of this screen, also of those removed below. */
      const savedRule = new Map<string, string>();
      for (const [id, prev] of Array.from(latestById.entries())) {
        if (!id.endsWith(`::${pagePath}`)) continue;
        if (prev.ruleFile) savedRule.set(id, prev.ruleFile);
        const staleEl = findBySelector(doc, prev.selector);
        const stillOnPage = Boolean(staleEl);
        const prevCleanRule = prev.ruleFile ? prev.ruleFile.replace(/^\.luci\/design\//, '') : null;
        if (prevCleanRule && unboundFigmaFiles.has(prevCleanRule)) {
          if (!stillOnPage || (staleEl && matchedEls.has(staleEl))) {
            latestById.delete(id);
            selectorById.delete(id);
          } else {
            turnedNoRule.add(id);
            latestById.set(id, {
              ...prev,
              checkedAt: new Date(startedAt).toISOString(),
              ruleFile: null,
              state: 'no-rule',
              matches: 0,
              differences: [],
              fixRounds: 0,
              needsHuman: false,
              reason: 'missing-rule',
              matchedRuleFile: prev.ruleFile ?? prev.matchedRuleFile,
              hadRule: true,
              note: undefined,
              excuse: null
            });
          }
          pruned = true;
          continue;
        }
        const staleRule = Boolean(prev.ruleFile) && !matchedRuleIds.has(id);
        if (staleRule && mayCome && ruleFiles.has(prevCleanRule!) && !(staleEl && matchedEls.has(staleEl))) {
          notYetThere.add(id);
          continue;
        }
        if (staleRule) {
          if (!stillOnPage || (staleEl && matchedEls.has(staleEl))) {
            latestById.delete(id);
            selectorById.delete(id);
          } else {
            turnedNoRule.add(id);
            latestById.set(id, {
              ...prev,
              checkedAt: new Date(startedAt).toISOString(),
              ruleFile: null,
              state: 'no-rule',
              matches: 0,
              differences: [],
              fixRounds: 0,
              needsHuman: false,
              reason: 'missing-rule',
              matchedRuleFile: prev.ruleFile ?? prev.matchedRuleFile,
              hadRule: true,
              note: undefined,
              excuse: null
            });
          }
          pruned = true;
          continue;
        }
        const staleNoRule = prev.state === 'no-rule' && !changedIds.has(id) && (Boolean(runOpts.forceAll) || !hasPriorBaselines);
        if (staleNoRule && !(prev.hadRule && stillOnPage)) {
          latestById.delete(id);
          selectorById.delete(id);
          pruned = true;
        }
      }

      contentMissing = notYetThere.size > 0;

      baselines = nextBaselines;
      saveBaselines(win, `${storageKey}:${win.location.pathname}`, baselines);

      const finish = async (updated: readonly SpecComponent[], widths: number[]) => {
        await refreshEdits();
        const seenAt = countsFrom(startedAt);
        // What is on the page was checked, but this check counts for no edit while a component may still come
        countedThrough = contentMissing ? Math.min(seenAt, ...edits.filter(e => e.at <= startedAt).map(e => e.at - 1)) : seenAt;
        // Another tab of this screen may show what this one doesn't: that stays, and it counts once that tab checked it
        const answers = pruned ? await otherTabs.ask(pagePath) : [];
        const mine = new Set(latestById.keys());
        const isLive = (file: string) => { const f = file.replace(/^\.luci\/design\//, ''); return ruleFiles.has(f) && !unboundFigmaFiles.has(f); };
        const keep = new Set(answers
          .flatMap(a => a.rows ?? [...savedRule].map(([id, ruleFile]) => ({ id, ruleFile })))
          .filter(r => !mine.has(r.id) && isLive(r.ruleFile))
          .map(r => r.id));
        const tabsCount = keep.size > 0 ? Math.min(...answers.filter(a => !a.rows || a.rows.some(r => keep.has(r.id))).map(a => a.countedThrough)) : Infinity;
        shownElsewhere = keep;
        waitsForTab = tabsCount < countedThrough;
        askedTabsAt = Date.now();
        tabMisses = 0;
        const lastCheckedAt = new Date(Math.min(countedThrough, tabsCount)).toISOString();
        // `replace` removes what isn't sent; otherwise a result this page couldn't look at isn't its to send
        const own = [...latestById.values()].filter(v => v.id.endsWith(`::${pagePath}`) && (pruned || !notYetThere.has(v.id)));
        if (seenAt > 0) {
          const checkedAt = new Date(seenAt).toISOString();
          for (const verdict of [...updated, ...own.filter(v => turnedNoRule.has(v.id))]) verdict.checkedAt = checkedAt;
        }
        if (updated.length > 0 || pruned) {
          options.onVerdicts(own, widths, { ...(pruned ? { replace: true } : {}), ...(keep.size > 0 ? { keep: [...keep] } : {}), page: pagePath, lastCheckedAt });
        } else {
          options.onChecked?.(lastCheckedAt);
        }
      };

      if (dirty.length === 0) {
        await finish([], projectWidths);
        return [...latestById.values()];
      }

      // Evaluate each ruled component at its own stated widths (e.g. Figma frame width or [375, 1440] default),
      // NEVER assuming other widths match just because no @media rule matched at the current viewport.
      const neededWidths = [...new Set(dirty.flatMap(d => d.ruleWidths))].sort((a, b) => a - b);
      const needsWarmFrames = isRealOrigin && dirty.some(d => d.match.rule !== null);
      const missingWidths = needsWarmFrames ? neededWidths.filter(w => w !== curWidth) : [];
      const frameByWidth = new Map<number, { doc: Document; live: LiveSnapshot }>();
      let frameBlocked = false;

      const updated: SpecComponent[] = [];
      await whileEvaluating(async () => {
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

        const checkedAt = new Date(startedAt).toISOString();

        const evaluateAtWidth = async (
          targetLive: LiveSnapshot,
          targetEntry: ElementSnapshot,
          w: number,
          choice: DesignChoice,
          ruleFile: string,
          ambiguousRule: boolean,
          excuse: SpecComponent['excuse'],
          variantLayer?: { fileKey?: string; nodeId: string }
        ) => {
          const checkRes = await withoutOwnMutations(() => checkAgainst(
            targetLive,
            targetEntry,
            choice,
            undefined,
            variantLayer ? { variantLayer } : undefined
          ));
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
          return { ok: true as const, evaluated, variant: checkRes.result.variant };
        };

        for (const item of dirty) {
          const { el, entry, id, match, ruleWidths } = item;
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
              ...(prev?.ruleFile || prev?.hadRule ? { hadRule: true, ...(prev.ruleFile ?? prev.matchedRuleFile ? { matchedRuleFile: prev.ruleFile ?? prev.matchedRuleFile } : {}) } : {}),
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
          const matchingLayerBindings = (match.rule.variantBindings ?? []).filter(b => {
            if (b.selector === entry.selector) return true;
            try { return el.matches(b.selector); } catch { return false; }
          });
          const boundVariantLayer = matchingLayerBindings.length === 1
            ? { fileKey: matchingLayerBindings[0]!.fileKey, nodeId: matchingLayerBindings[0]!.nodeId }
            : undefined;
          const hasMq = mediaQueriesFor(el).length > 0;

          let combinedDiffs: SpecDifference[] = [];
          let totalMatches = 0;
          let finalState: SpecComponent['state'] = 'on-spec';
          const widthsChecked: number[] = [];
          let checkedVariant: string | undefined;
          let note: string | undefined;
          let verdictReason: SpecVerdictReason | undefined;

          // Synthetic about:blank documents cannot load hidden iframes of themselves; evaluate live directly,
          // and count a width as checked only when live actually matches that rule's stated width.
          const liveMatchForRule = ruleWidths.includes(curWidth) ? curWidth : null;
          if (!isRealOrigin) {
            const evalWidth = liveMatchForRule ?? ruleWidths[ruleWidths.length - 1] ?? DEFAULT_SPEC_WIDTHS[1];
            const liveEval = await evaluateAtWidth(
              live, entry, evalWidth, choice, ruleFile, match.ambiguous, prev?.excuse ?? null, boundVariantLayer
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
            checkedVariant = liveEval.variant;
            finalState = ev.state;
            totalMatches = ev.matches;
            combinedDiffs = [...ev.differences];
            verdictReason = ev.reason;
            if (finalState === 'no-rule' && ev.reason && ev.reason !== 'excused') {
              note = ev.reason === 'low-confidence-match' && !isFigmaRule(match.rule)
                ? "This element doesn't look like the saved rule."
                : SPEC_REASON_MESSAGES[ev.reason];
            }
            if (finalState !== 'no-rule' && liveMatchForRule !== null) {
              widthsChecked.push(liveMatchForRule);
            }
          } else {
            // Check ONLY this rule's stated widths (e.g. Figma frame width or [375, 1440]), never win.innerWidth unless it matches.
            const seenDiffKey = new Set<string>();
            const uncheckedWidths: number[] = [];
            let checkedAny = false;
            let allNoRule = true;
            let firstErrMessage: string | undefined;
            let firstNoRuleReason: SpecVerdictReason | undefined;

            for (const w of ruleWidths) {
              let targetLive: LiveSnapshot | null = null;
              let targetEntry: ElementSnapshot | null = null;
              if (w === curWidth) {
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
                targetLive, targetEntry, w, choice, ruleFile, match.ambiguous, prev?.excuse ?? null, boundVariantLayer
              );
              if (!evalRes.ok) {
                firstErrMessage ??= evalRes.message;
                uncheckedWidths.push(w);
                continue;
              }
              checkedAny = true;
              widthsChecked.push(w);
              if (evalRes.variant) checkedVariant ??= evalRes.variant;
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
                note = formatWidthNotCheckedNote(uncheckedWidths.length > 0 ? uncheckedWidths : ruleWidths);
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
              note = formatWidthNotCheckedNote(uncheckedWidths.length > 0 ? uncheckedWidths : ruleWidths);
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
            ...(finalState !== 'no-rule' && checkedVariant ? { variant: checkedVariant } : {}),
            ...(finalState === 'no-rule' && verdictReason === 'low-confidence-match' ? { matchedRuleFile: ruleFile } : {}),
            ...(note ? { note } : {}),
            ...(finalState === 'excused' && prev?.excuse ? { excuse: prev.excuse } : {})
          };
          latestById.set(id, verdict);
          selectorById.set(id, entry.selector);
          updated.push(verdict);
        }
      });

      const batchWidths = [...new Set(dirty.filter(d => d.ruleWidths.length > 0).flatMap(d => d.ruleWidths))].sort((a, b) => a - b);
      await finish(updated, batchWidths.length > 0 ? batchWidths : projectWidths);
      return [...latestById.values()];
    } finally {
      running = false;
      options.onChecking?.(false);
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        scheduleCheck();
      } else if (changedDuringCheck && !runOpts.followUp && !timer) {
        // One more check, and only one: a page can answer every check with a change of its own
        scheduleCheck({ followUp: true });
      }
    }
  }

  function scheduleCheck({ followUp = false } = {}): void {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    followUpNext = followUp;
    timer = setTimeout(() => {
      timer = null;
      void evaluateBatch({ followUp: followUpNext });
    }, debounceMs);
  }

  observer = new MutationObserver(mutations => {
    if (stopped) return;
    if (evaluatingComponents) {
      noteChangesDuringCheck(mutations);
      return;
    }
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
  if (options.getEditRecords) void pollEdits();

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
      if (pollTimer) clearTimeout(pollTimer);
      reloadObserver?.disconnect();
      otherTabs.close();
      observer?.disconnect();
      doc.removeEventListener('load', onSheetLoad, true);
      destroyWarmFrame();
    }
  };
}
