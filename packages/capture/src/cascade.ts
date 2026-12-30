/**
 * CSS Cascade Level 5 reader (v0.9): collects stylesheet rules with source provenance,
 * respects @layer ordering (including !important reversal), evaluates @container size queries,
 * unpacks shorthands (including inset, grid-template, grid, and var()), extracts declared --*
 * custom properties, and supports <= 40 ms async chunking for large pages.
 */
import {
  hasRules,
  isContainerRule,
  isLayerBlockRule,
  isLayerStatementRule,
  isMediaRule,
  isShadowRoot,
  isStyleRule,
  isSupportsRule,
  windowOf,
  mediaMatches
} from './realm.js';
import type { SnapshotProperty } from './model.js';

/** Selectors that depend on interaction or style pseudo-elements: they don't describe the resting element. */
const STATEFUL = /::|:(hover|focus|focus-visible|focus-within|active|visited|target|checked)\b/;
const STATE_PSEUDO_CLASS = /:(hover|focus|focus-visible|focus-within|active|visited|target|checked)\b/;
const PSEUDO_ELEMENT_TAIL = /^(.*?)(::[a-z-]+)$/i;
const FORM_FIELD_PSEUDO_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const FORM_FIELD_PSEUDO_EXACT = new Set([
  '::placeholder',
  '::file-selector-button',
  '::-webkit-input-placeholder',
  '::-webkit-inner-spin-button',
  '::-webkit-outer-spin-button',
  '::-webkit-calendar-picker-indicator',
  '::-webkit-file-upload-button',
  '::-webkit-date-and-time-value',
  '::-webkit-datetime-edit',
  '::-webkit-color-swatch'
]);
const FORM_FIELD_PSEUDO_PREFIXES = [
  '::-webkit-search-',
  '::-webkit-datetime-edit-',
  '::-webkit-slider-',
  '::-webkit-color-swatch-'
];

function isFormFieldPseudo(pseudoName: string): boolean {
  if (FORM_FIELD_PSEUDO_EXACT.has(pseudoName)) return true;
  return FORM_FIELD_PSEUDO_PREFIXES.some(prefix => pseudoName.startsWith(prefix));
}

function canHostPseudoElement(el: Element, pseudoName: string): boolean {
  const tag = el.tagName.toUpperCase();
  if (isFormFieldPseudo(pseudoName)) {
    return FORM_FIELD_PSEUDO_TAGS.has(tag);
  }
  if (pseudoName === '::backdrop') {
    return tag === 'DIALOG';
  }
  if (pseudoName === '::-webkit-details-marker') {
    return tag === 'SUMMARY';
  }
  if (pseudoName.startsWith('::-webkit-progress-')) {
    return tag === 'PROGRESS';
  }
  if (pseudoName.startsWith('::-webkit-meter-')) {
    return tag === 'METER';
  }
  return true;
}

// Longhand -> [shorthand, index among top/right/bottom/left (or row/column/block/inline pairs)]
const SHORTHANDS: Partial<Record<string, [string, number]>> = {
  'padding-top': ['padding', 0], 'padding-right': ['padding', 1], 'padding-bottom': ['padding', 2], 'padding-left': ['padding', 3],
  'margin-top': ['margin', 0], 'margin-right': ['margin', 1], 'margin-bottom': ['margin', 2], 'margin-left': ['margin', 3],
  'top': ['inset', 0], 'right': ['inset', 1], 'bottom': ['inset', 2], 'left': ['inset', 3],
  'border-top-color': ['border-color', 0], 'border-right-color': ['border-color', 1], 'border-bottom-color': ['border-color', 2], 'border-left-color': ['border-color', 3],
  'border-top-width': ['border-width', 0], 'border-right-width': ['border-width', 1], 'border-bottom-width': ['border-width', 2], 'border-left-width': ['border-width', 3],
  'border-top-style': ['border-style', 0], 'border-right-style': ['border-style', 1], 'border-bottom-style': ['border-style', 2], 'border-left-style': ['border-style', 3],
  'row-gap': ['gap', 0], 'column-gap': ['gap', 1],
  'margin-block-start': ['margin-block', 0], 'margin-block-end': ['margin-block', 1],
  'margin-inline-start': ['margin-inline', 0], 'margin-inline-end': ['margin-inline', 1],
  'padding-block-start': ['padding-block', 0], 'padding-block-end': ['padding-block', 1],
  'padding-inline-start': ['padding-inline', 0], 'padding-inline-end': ['padding-inline', 1],
  'overflow-x': ['overflow', 0], 'overflow-y': ['overflow', 1],
  'overscroll-behavior-x': ['overscroll-behavior', 0], 'overscroll-behavior-y': ['overscroll-behavior', 1],
  'align-items': ['place-items', 0], 'justify-items': ['place-items', 1],
  'align-content': ['place-content', 0], 'justify-content': ['place-content', 1],
  'align-self': ['place-self', 0], 'justify-self': ['place-self', 1],
  'border-block-start-width': ['border-block-width', 0], 'border-block-end-width': ['border-block-width', 1],
  'border-block-start-style': ['border-block-style', 0], 'border-block-end-style': ['border-block-style', 1],
  'border-block-start-color': ['border-block-color', 0], 'border-block-end-color': ['border-block-color', 1],
  'border-inline-start-width': ['border-inline-width', 0], 'border-inline-end-width': ['border-inline-width', 1],
  'border-inline-start-style': ['border-inline-style', 0], 'border-inline-end-style': ['border-inline-style', 1],
  'border-inline-start-color': ['border-inline-color', 0], 'border-inline-end-color': ['border-inline-color', 1]
};

const PAIR_SHORTHAND_NAMES = new Set([
  'gap',
  'margin-block',
  'margin-inline',
  'padding-block',
  'padding-inline',
  'overflow',
  'overscroll-behavior',
  'place-items',
  'place-content',
  'place-self',
  'border-block-width',
  'border-block-style',
  'border-block-color',
  'border-inline-width',
  'border-inline-style',
  'border-inline-color'
]);

/** Shorthands mapped to their CSS longhand properties for untraced-property filtering & resolution. */
export const CSS_SHORTHAND_LONGHANDS: Readonly<Record<string, readonly string[]>> = {
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  inset: ['top', 'right', 'bottom', 'left'],
  'inset-block': ['inset-block-start', 'inset-block-end'],
  'inset-inline': ['inset-inline-start', 'inset-inline-end'],
  'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-style': ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  'border-top': ['border-top-width', 'border-top-style', 'border-top-color'],
  'border-right': ['border-right-width', 'border-right-style', 'border-right-color'],
  'border-bottom': ['border-bottom-width', 'border-bottom-style', 'border-bottom-color'],
  'border-left': ['border-left-width', 'border-left-style', 'border-left-color'],
  border: [
    'border-top-width', 'border-top-style', 'border-top-color',
    'border-right-width', 'border-right-style', 'border-right-color',
    'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
    'border-left-width', 'border-left-style', 'border-left-color'
  ],
  gap: ['row-gap', 'column-gap'],
  'grid-gap': ['row-gap', 'column-gap'],
  'grid-row-gap': ['row-gap'],
  'grid-column-gap': ['column-gap'],
  flex: ['flex-grow', 'flex-shrink', 'flex-basis'],
  'flex-flow': ['flex-direction', 'flex-wrap'],
  'grid-template': ['grid-template-rows', 'grid-template-columns', 'grid-template-areas'],
  grid: ['grid-template-rows', 'grid-template-columns', 'grid-template-areas', 'grid-auto-flow', 'grid-auto-rows', 'grid-auto-columns'],
  transition: ['transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay', 'transition-behavior'],
  outline: ['outline-width', 'outline-style', 'outline-color'],
  overflow: ['overflow-x', 'overflow-y'],
  'overscroll-behavior': ['overscroll-behavior-x', 'overscroll-behavior-y'],
  'margin-block': ['margin-block-start', 'margin-block-end'],
  'margin-inline': ['margin-inline-start', 'margin-inline-end'],
  'padding-block': ['padding-block-start', 'padding-block-end'],
  'padding-inline': ['padding-inline-start', 'padding-inline-end'],
  'border-block-width': ['border-block-start-width', 'border-block-end-width'],
  'border-block-style': ['border-block-start-style', 'border-block-end-style'],
  'border-block-color': ['border-block-start-color', 'border-block-end-color'],
  'border-inline-width': ['border-inline-start-width', 'border-inline-end-width'],
  'border-inline-style': ['border-inline-start-style', 'border-inline-end-style'],
  'border-inline-color': ['border-inline-start-color', 'border-inline-end-color'],
  'border-block-start': ['border-block-start-width', 'border-block-start-style', 'border-block-start-color'],
  'border-block-end': ['border-block-end-width', 'border-block-end-style', 'border-block-end-color'],
  'border-inline-start': ['border-inline-start-width', 'border-inline-start-style', 'border-inline-start-color'],
  'border-inline-end': ['border-inline-end-width', 'border-inline-end-style', 'border-inline-end-color'],
  'border-block': [
    'border-block-start-width', 'border-block-start-style', 'border-block-start-color',
    'border-block-end-width', 'border-block-end-style', 'border-block-end-color'
  ],
  'border-inline': [
    'border-inline-start-width', 'border-inline-start-style', 'border-inline-start-color',
    'border-inline-end-width', 'border-inline-end-style', 'border-inline-end-color'
  ],
  'text-decoration': ['text-decoration-line', 'text-decoration-color', 'text-decoration-style', 'text-decoration-thickness'],
  background: [
    'background-image', 'background-position-x', 'background-position-y', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin', 'background-clip', 'background-color'
  ],
  'background-position': ['background-position-x', 'background-position-y'],
  mask: ['mask-image', 'mask-position', 'mask-size', 'mask-repeat', 'mask-origin', 'mask-clip', 'mask-composite', 'mask-mode'],
  '-webkit-mask': ['-webkit-mask-image', '-webkit-mask-position', '-webkit-mask-size', '-webkit-mask-repeat', '-webkit-mask-origin', '-webkit-mask-clip', '-webkit-mask-composite'],
  'list-style': ['list-style-type', 'list-style-position', 'list-style-image'],
  columns: ['column-width', 'column-count'],
  'column-rule': ['column-rule-width', 'column-rule-style', 'column-rule-color'],
  'place-items': ['align-items', 'justify-items'],
  'place-content': ['align-content', 'justify-content'],
  'place-self': ['align-self', 'justify-self'],
  'grid-area': ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end'],
  'grid-row': ['grid-row-start', 'grid-row-end'],
  'grid-column': ['grid-column-start', 'grid-column-end'],
  'contain-intrinsic-size': ['contain-intrinsic-width', 'contain-intrinsic-height'],
  container: ['container-name', 'container-type'],
  font: ['font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
  animation: [
    'animation-name', 'animation-duration', 'animation-timing-function', 'animation-delay',
    'animation-iteration-count', 'animation-direction', 'animation-fill-mode', 'animation-play-state', 'animation-timeline'
  ],
  'scroll-margin': ['scroll-margin-top', 'scroll-margin-right', 'scroll-margin-bottom', 'scroll-margin-left'],
  'scroll-padding': ['scroll-padding-top', 'scroll-padding-right', 'scroll-padding-bottom', 'scroll-padding-left'],
  'scroll-margin-block': ['scroll-margin-block-start', 'scroll-margin-block-end'],
  'scroll-margin-inline': ['scroll-margin-inline-start', 'scroll-margin-inline-end'],
  'scroll-padding-block': ['scroll-padding-block-start', 'scroll-padding-block-end'],
  'scroll-padding-inline': ['scroll-padding-inline-start', 'scroll-padding-inline-end']
};

/** Split a value on spaces that are not inside parentheses or quotes: "var(--a) 2px" -> ["var(--a)", "2px"]. */
export function topLevelParts(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && value[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function splitTopLevelSlash(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && value[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '/' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

function sideOf(parts: readonly string[], index: number, isPair: boolean): string | undefined {
  if (isPair) return parts.length === 1 ? parts[0] : parts[index];
  if (parts.length === 0 || parts.length > 4) return undefined;
  const map = parts.length === 1 ? [0, 0, 0, 0] : parts.length === 2 ? [0, 1, 0, 1] : parts.length === 3 ? [0, 1, 2, 1] : [0, 1, 2, 3];
  return parts[map[index]!];
}

const BORDER_STYLES = /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/;
const LENGTH = /^-?\d*\.?\d+[a-z%]*$|^(thin|medium|thick)$|^calc\(/;

/** The color part of a border shorthand ("1px solid var(--line)" -> "var(--line)"). */
function borderColorPart(value: string): string | undefined {
  return topLevelParts(value).find(p => !BORDER_STYLES.test(p) && !LENGTH.test(p));
}

/** The width part of a border shorthand ("2px solid var(--border)" -> "2px"). */
function borderWidthPart(value: string): string | undefined {
  return topLevelParts(value).find(p => LENGTH.test(p));
}

/** The style part of a border shorthand ("2px solid var(--border)" -> "solid"). */
function borderStylePart(value: string): string | undefined {
  return topLevelParts(value).find(p => BORDER_STYLES.test(p));
}

const BACKGROUND_WORDS = /^(none|repeat|repeat-x|repeat-y|no-repeat|space|round|scroll|fixed|local|border-box|padding-box|content-box|text|left|right|top|bottom|center|auto|cover|contain|\/)$/i;

/**
 * The color of a background shorthand's last layer: "var(--brand)", "url(a.png) var(--bg) no-repeat"
 * -> the variable. Images, gradients, positions, sizes and keywords are not it.
 */
export function backgroundColorPart(value: string): string | undefined {
  const layers = value.split(/,(?![^(]*\))/);
  const parts = topLevelParts(layers[layers.length - 1]!.replace(/\//g, ' / '));
  const colors = parts.filter(p => !BACKGROUND_WORDS.test(p) && !LENGTH.test(p) && !/^(url|image|image-set|cross-fade|element|(repeating-)?(linear|radial|conic)-gradient)\(/i.test(p));
  return colors.length === 1 ? colors[0] : undefined;
}

const HAS_VAR = /\bvar\(/i;
const GRID_TEMPLATE_PROPS = new Set(['grid-template-rows', 'grid-template-columns', 'grid-template-areas']);
const GRID_LONGHAND_PROPS = new Set([
  'grid-template-rows', 'grid-template-columns', 'grid-template-areas', 'grid-template',
  'grid-auto-flow', 'grid-auto-rows', 'grid-auto-columns'
]);

export type DeclaredDetailedResult =
  | { status: 'declared'; value: string; important: boolean }
  | { status: 'ambiguous'; important: boolean };

function unpackGridTemplate(
  raw: string,
  prop: string,
  important: boolean
): DeclaredDetailedResult | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'none') {
    return { status: 'declared', value: 'none', important };
  }
  const slash = splitTopLevelSlash(trimmed);
  if (slash.length > 2) return { status: 'ambiguous', important };
  if (slash.length === 1) {
    // No '/': if it contains var(), we cannot tell rows vs columns vs areas
    if (HAS_VAR.test(trimmed)) return { status: 'ambiguous', important };
    const tokens = topLevelParts(trimmed);
    const areas = tokens.filter(t => t.startsWith('"') || t.startsWith("'"));
    const tracks = tokens.filter(t => !t.startsWith('"') && !t.startsWith("'"));
    if (prop === 'grid-template-areas') return { status: 'declared', value: areas.length ? areas.join(' ') : 'none', important };
    if (prop === 'grid-template-rows') return { status: 'declared', value: tracks.length ? tracks.join(' ') : (areas.length ? 'auto' : 'none'), important };
    if (prop === 'grid-template-columns') return { status: 'declared', value: 'none', important };
    return null;
  }
  const [left, right] = [slash[0]!, slash[1]!];
  if (!left || !right) return { status: 'ambiguous', important };
  if (prop === 'grid-template-columns') {
    return { status: 'declared', value: right, important };
  }
  const leftTokens = topLevelParts(left);
  const areas = leftTokens.filter(t => t.startsWith('"') || t.startsWith("'"));
  const tracks = leftTokens.filter(t => !t.startsWith('"') && !t.startsWith("'"));
  const leftHasVar = leftTokens.some(t => HAS_VAR.test(t));
  if (prop === 'grid-template-areas') {
    if (areas.length) return { status: 'declared', value: areas.join(' '), important };
    if (leftHasVar) return { status: 'ambiguous', important };
    return { status: 'declared', value: 'none', important };
  }
  if (prop === 'grid-template-rows') {
    if (tracks.length) return { status: 'declared', value: tracks.join(' '), important };
    if (areas.length) return { status: 'declared', value: 'auto', important };
    return leftHasVar ? { status: 'ambiguous', important } : { status: 'declared', value: 'none', important };
  }
  return null;
}

function unpackGridShorthand(
  raw: string,
  prop: string,
  important: boolean
): DeclaredDetailedResult | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'none') {
    if (prop === 'grid-auto-flow') return { status: 'declared', value: 'row', important };
    if (prop === 'grid-auto-rows' || prop === 'grid-auto-columns') return { status: 'declared', value: 'auto', important };
    return { status: 'declared', value: 'none', important };
  }
  const slash = splitTopLevelSlash(trimmed);
  if (slash.length === 1) {
    if (HAS_VAR.test(trimmed)) return { status: 'ambiguous', important };
    if (prop === 'grid-template') return { status: 'declared', value: trimmed, important };
    return unpackGridTemplate(trimmed, prop, important);
  }
  if (slash.length > 2) return { status: 'ambiguous', important };
  const [left, right] = [slash[0]!, slash[1]!];
  if (!left || !right) return { status: 'ambiguous', important };

  const leftParts = topLevelParts(left);
  const rightParts = topLevelParts(right);
  const leftAuto = leftParts[0]?.toLowerCase() === 'auto-flow';
  const rightAuto = rightParts[0]?.toLowerCase() === 'auto-flow';

  if (leftAuto && rightAuto) return { status: 'ambiguous', important };

  if (leftAuto) {
    const dense = leftParts[1]?.toLowerCase() === 'dense';
    const trackParts = leftParts.slice(dense ? 2 : 1);
    if (prop === 'grid-auto-flow') return { status: 'declared', value: dense ? 'row dense' : 'row', important };
    if (prop === 'grid-auto-rows') return { status: 'declared', value: trackParts.length ? trackParts.join(' ') : 'auto', important };
    if (prop === 'grid-auto-columns') return { status: 'declared', value: 'auto', important };
    if (prop === 'grid-template-columns') return { status: 'declared', value: right, important };
    if (prop === 'grid-template-rows' || prop === 'grid-template-areas') return { status: 'declared', value: 'none', important };
    if (prop === 'grid-template') return { status: 'declared', value: 'none', important };
    return null;
  }

  if (rightAuto) {
    const dense = rightParts[1]?.toLowerCase() === 'dense';
    const trackParts = rightParts.slice(dense ? 2 : 1);
    if (prop === 'grid-auto-flow') return { status: 'declared', value: dense ? 'column dense' : 'column', important };
    if (prop === 'grid-auto-columns') return { status: 'declared', value: trackParts.length ? trackParts.join(' ') : 'auto', important };
    if (prop === 'grid-auto-rows') return { status: 'declared', value: 'auto', important };
    if (prop === 'grid-template-rows') return { status: 'declared', value: left, important };
    if (prop === 'grid-template-columns' || prop === 'grid-template-areas') return { status: 'declared', value: 'none', important };
    if (prop === 'grid-template') return { status: 'declared', value: 'none', important };
    return null;
  }

  if (prop === 'grid-template') return { status: 'declared', value: trimmed, important };
  if (prop === 'grid-auto-flow') return { status: 'declared', value: 'row', important };
  if (prop === 'grid-auto-rows' || prop === 'grid-auto-columns') return { status: 'declared', value: 'auto', important };
  return unpackGridTemplate(trimmed, prop, important);
}

/** Detailed declared-value lookup: distinguishes missing (`null`), unambiguous declaration, and ambiguous shorthand `var()`. */
export function declaredDetailed(style: CSSStyleDeclaration, prop: string): DeclaredDetailedResult | null {
  const own = style.getPropertyValue(prop).trim();
  if (own) return { status: 'declared', value: own, important: style.getPropertyPriority(prop) === 'important' };

  // "background: var(--brand)": Chromium leaves background-color empty while the shorthand holds a variable (B-01)
  if (prop === 'background-color') {
    const bg = style.getPropertyValue('background').trim();
    const color = bg ? backgroundColorPart(bg) : undefined;
    return color ? { status: 'declared', value: color, important: style.getPropertyPriority('background') === 'important' } : null;
  }

  // Logical inset-block / inset-inline for horizontal writing modes
  if (prop === 'top' || prop === 'bottom') {
    const ib = style.getPropertyValue('inset-block').trim();
    if (ib) {
      const side = sideOf(topLevelParts(ib), prop === 'top' ? 0 : 1, true);
      if (side) return { status: 'declared', value: side, important: style.getPropertyPriority('inset-block') === 'important' };
    }
  }
  if (prop === 'left' || prop === 'right') {
    const ii = style.getPropertyValue('inset-inline').trim();
    if (ii) {
      const side = sideOf(topLevelParts(ii), prop === 'left' ? 0 : 1, true);
      if (side) return { status: 'declared', value: side, important: style.getPropertyPriority('inset-inline') === 'important' };
    }
  }

  const short = SHORTHANDS[prop as SnapshotProperty] ?? SHORTHANDS[prop];
  if (short) {
    const value = style.getPropertyValue(short[0]).trim();
    if (value) {
      const parts = topLevelParts(value);
      const side = sideOf(parts, short[1], PAIR_SHORTHAND_NAMES.has(short[0]));
      if (side) return { status: 'declared', value: side, important: style.getPropertyPriority(short[0]) === 'important' };
      if (HAS_VAR.test(value)) return { status: 'ambiguous', important: style.getPropertyPriority(short[0]) === 'important' };
      return null;
    }
  }

  // grid-template -> grid-template-rows / grid-template-columns / grid-template-areas
  if (GRID_TEMPLATE_PROPS.has(prop)) {
    const gt = style.getPropertyValue('grid-template').trim();
    if (gt) {
      const res = unpackGridTemplate(gt, prop, style.getPropertyPriority('grid-template') === 'important');
      if (res) return res;
    }
  }

  // grid -> grid-template / grid-template-* / grid-auto-*
  if (GRID_LONGHAND_PROPS.has(prop)) {
    const g = style.getPropertyValue('grid').trim();
    if (g) {
      const res = unpackGridShorthand(g, prop, style.getPropertyPriority('grid') === 'important');
      if (res) return res;
    }
  }

  // A border color, width, or style can also come from "border-top: 1px solid x" or "border: 1px solid x"
  const borderMatch = /^border-(top|right|bottom|left)-(color|width|style)$/.exec(prop);
  if (borderMatch) {
    const [, side, kind] = borderMatch;
    const extract = kind === 'color' ? borderColorPart : kind === 'width' ? borderWidthPart : borderStylePart;
    for (const shorthand of [`border-${side}`, 'border']) {
      const v = style.getPropertyValue(shorthand).trim();
      const part = v ? extract(v) : undefined;
      if (part) return { status: 'declared', value: part, important: style.getPropertyPriority(shorthand) === 'important' };
    }
  }

  // An outline color, width, or style can also come from "outline: 2px solid red"
  const outlineMatch = /^outline-(color|width|style)$/.exec(prop);
  if (outlineMatch) {
    const kind = outlineMatch[1]!;
    const extract = kind === 'color' ? borderColorPart : kind === 'width' ? borderWidthPart : borderStylePart;
    const v = style.getPropertyValue('outline').trim();
    const part = v ? extract(v) : undefined;
    if (part) return { status: 'declared', value: part, important: style.getPropertyPriority('outline') === 'important' };
  }
  return null;
}

/** A property's declared value in one style block, from its longhand or its shorthand. */
export function declared(style: CSSStyleDeclaration, prop: string): { value: string; important: boolean } | null {
  const res = declaredDetailed(style, prop);
  if (!res || res.status !== 'declared') return null;
  return { value: res.value, important: res.important };
}

/** Approximate selector specificity as one number (ids, then classes/attributes/pseudo-classes, then types). */
export function specificity(selector: string): number {
  const s = selector.replace(/:(not|is|has)\(([^)]*)\)/g, ' $2').replace(/:where\([^)]*\)/g, '');
  const ids = (s.match(/#[\w-]+/g) ?? []).length;
  const classes = (s.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+(\([^)]*\))?/g) ?? []).length;
  const types = (s.replace(/\[[^\]]*\]/g, '').match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length + (s.match(/::[\w-]+/g) ?? []).length;
  return ids * 10000 + classes * 100 + types;
}

export interface ContainerCondition {
  name: string;
  query: string;
}

export interface CascadeMatch {
  style: CSSStyleDeclaration;
  specificity: number;
  order: number;
  /** True when unlayered (outranks all layered normal rules; reversed under !important). */
  unlayered?: boolean;
  /** Cascade layer tuple order ([Infinity] for unlayered, [...parentOrdinals, Infinity] for layered). */
  layerOrder?: readonly number[];
  /** Stylesheet provenance identifier (data-vite-dev-id, sheet href, or inline index). */
  sheetId?: string;
  /** Raw stylesheet href or data-vite-dev-id when available. */
  sheetHref?: string;
  /** Normalized CSS rule text for Blink rule-trace comparison. */
  ruleText?: string;
  /** True when an @container rule matched the selector but its condition couldn't be evaluated. */
  unsupportedContainer?: boolean;
}

export interface CascadeState {
  allReadable: boolean;
  order: number;
  /** Per-sheet normalized rule texts collected from readable sheets. */
  sheetRules?: Record<string, string[]>;
  /** When true, also collect `::before`, `::after`, and other `::*` pseudo-element matches per host element. */
  collectPseudos?: boolean;
  /** Collected pseudo-element matches keyed by host Element -> pseudo name (`::before`, `::after`, ...). */
  pseudoMatches?: Map<Element, Map<string, CascadeMatch[]>>;
}

/** Registry for CSS Cascade Level 5 @layer ordering within a document/shadow tree. */
class LayerRegistry {
  private readonly rootChildren = new Map<string, { index: number; children: Map<string, unknown> }>();
  private anonCounter = 0;

  private ensurePath(segments: readonly string[]): number[] {
    let map = this.rootChildren;
    const order: number[] = [];
    for (const rawSeg of segments) {
      const seg = rawSeg.trim();
      if (!seg) continue;
      let node = map.get(seg);
      if (!node) {
        node = { index: map.size + 1, children: new Map() };
        map.set(seg, node);
      }
      order.push(node.index);
      map = node.children as Map<string, { index: number; children: Map<string, unknown> }>;
    }
    return order;
  }

  registerStatement(names: readonly string[], prefix: readonly string[]): void {
    for (const full of names) {
      const segs = full.split('.').map(s => s.trim()).filter(Boolean);
      if (segs.length) this.ensurePath([...prefix, ...segs]);
    }
  }

  enterBlock(name: string, prefix: readonly string[]): string[] {
    const trimmed = name.trim();
    const segs = trimmed
      ? trimmed.split('.').map(s => s.trim()).filter(Boolean)
      : [`__anon_${this.anonCounter++}`];
    const full = [...prefix, ...segs];
    this.ensurePath(full);
    return full;
  }

  orderFor(layerPath: readonly string[]): { unlayered: boolean; layerOrder: number[] } {
    if (layerPath.length === 0) return { unlayered: true, layerOrder: [Infinity] };
    // Direct rules inside @layer A outrank sub-layers @layer A.B in normal cascade ([...path, Infinity])
    return { unlayered: false, layerOrder: [...this.ensurePath(layerPath), Infinity] };
  }
}

function compareLayerOrder(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? Infinity;
    const vb = b[i] ?? Infinity;
    if (va !== vb) return va - vb;
  }
  return 0;
}

interface CollectedCascadeRule {
  rule: CSSStyleRule;
  unlayered: boolean;
  layerOrder: number[];
  containers: ContainerCondition[];
  sheetId: string;
  sheetHref?: string;
  ruleText: string;
}

function sheetProvenance(sheet: CSSStyleSheet, index: number, isAdopted: boolean): { sheetId: string; sheetHref?: string } {
  const owner = sheet.ownerNode as Element | null;
  const viteId = owner?.getAttribute('data-vite-dev-id')?.trim();
  if (viteId) return { sheetId: viteId, sheetHref: viteId };
  if (sheet.href) return { sheetId: sheet.href, sheetHref: sheet.href };
  if (owner?.id) return { sheetId: `inline:#${owner.id}` };
  return { sheetId: isAdopted ? `adopted:${index}` : `inline:${index}` };
}

function normalizeRuleText(rule: CSSStyleRule, layerPath: readonly string[], containers: readonly ContainerCondition[]): string {
  const base = (rule.cssText || `${rule.selectorText} { ${rule.style.cssText} }`).replace(/\s+/g, ' ').trim();
  const prefixParts: string[] = [];
  if (layerPath.length) prefixParts.push(`@layer ${layerPath.join('.')}`);
  for (const c of containers) {
    prefixParts.push(`@container ${c.name ? `${c.name} ` : ''}${c.query}`.trim());
  }
  return prefixParts.length ? `${prefixParts.join(' ')} | ${base}` : base;
}

function parseContainerCondition(rule: { containerName?: string; containerQuery?: string; conditionText?: string }): ContainerCondition {
  if (typeof rule.containerQuery === 'string' && rule.containerQuery.trim()) {
    return { name: (rule.containerName ?? '').trim(), query: rule.containerQuery.trim() };
  }
  const raw = (rule.conditionText ?? '').trim();
  const idx = raw.indexOf('(');
  if (idx > 0) {
    return { name: raw.slice(0, idx).trim(), query: raw.slice(idx).trim() };
  }
  return { name: '', query: raw };
}

function collectCascadeRules(
  sheets: readonly { sheet: CSSStyleSheet; adopted: boolean }[],
  state: CascadeState,
  win: Window
): CollectedCascadeRule[] {
  const out: CollectedCascadeRule[] = [];
  const registry = new LayerRegistry();
  const sheetRules: Record<string, string[]> = (state.sheetRules ??= {});

  sheets.forEach(({ sheet, adopted }, idx) => {
    if (sheet.disabled) return;
    const prov = sheetProvenance(sheet, idx, adopted);
    const walk = (rules: CSSRuleList, layerPath: readonly string[], containers: readonly ContainerCondition[]) => {
      for (const rule of Array.from(rules)) {
        if (isStyleRule(rule)) {
          const { unlayered, layerOrder } = registry.orderFor(layerPath);
          const ruleText = normalizeRuleText(rule, layerPath, containers);
          (sheetRules[prov.sheetId] ??= []).push(ruleText);
          out.push({
            rule,
            unlayered,
            layerOrder,
            containers: [...containers],
            sheetId: prov.sheetId,
            ...(prov.sheetHref ? { sheetHref: prov.sheetHref } : {}),
            ruleText
          });
        } else if (isLayerStatementRule(rule)) {
          registry.registerStatement(Array.from(rule.nameList), layerPath);
        } else if (isLayerBlockRule(rule)) {
          const nextLayer = registry.enterBlock(rule.name, layerPath);
          walk(rule.cssRules, nextLayer, containers);
        } else if (isContainerRule(rule)) {
          const cond = parseContainerCondition(rule);
          walk(rule.cssRules, layerPath, [...containers, cond]);
        } else if (isMediaRule(rule)) {
          if (mediaMatches(win, rule.conditionText)) walk(rule.cssRules, layerPath, containers);
        } else if (isSupportsRule(rule)) {
          if (CSS.supports(rule.conditionText)) walk(rule.cssRules, layerPath, containers);
        } else if (hasRules(rule)) {
          walk(rule.cssRules, layerPath, containers);
        }
      }
    };
    try {
      walk(sheet.cssRules, [], []);
    } catch {
      state.allReadable = false; // cross-origin stylesheet
    }
  });

  return out;
}

/** Every readable style rule of these sheets, with nested @media/@supports/@layer rules that apply. */
function collectRules(sheets: Iterable<CSSStyleSheet>, out: CSSStyleRule[], state: { allReadable: boolean }, win: Window): void {
  const wrapped = Array.from(sheets).map(sheet => ({ sheet, adopted: false }));
  const cascadeState: CascadeState = { allReadable: state.allReadable, order: 0 };
  const collected = collectCascadeRules(wrapped, cascadeState, win);
  state.allReadable = cascadeState.allReadable;
  for (const item of collected) out.push(item.rule);
}

const sheetsOfEntries = (root: Document | ShadowRoot): { sheet: CSSStyleSheet; adopted: boolean }[] => [
  ...Array.from(root.styleSheets).map(sheet => ({ sheet, adopted: false })),
  ...(root.adoptedStyleSheets ?? []).map(sheet => ({ sheet, adopted: true }))
];

const sheetsOf = (root: Document | ShadowRoot): CSSStyleSheet[] => [
  ...Array.from(root.styleSheets),
  ...(root.adoptedStyleSheets ?? [])
];

interface ContainerMetrics {
  containerType: string;
  containerNames: string[];
  width: number;
  height: number;
  inlineSize: number;
  blockSize: number;
  fontSize: number;
}

type QueryEval = 'match' | 'no-match' | 'unsupported';

function readContainerMetrics(el: Element, win: Window, cache: WeakMap<Element, ContainerMetrics>): ContainerMetrics {
  const hit = cache.get(el);
  if (hit) return hit;
  const cs = win.getComputedStyle(el);
  const containerType = (cs.getPropertyValue('container-type') || 'normal').trim().toLowerCase();
  const rawNames = (cs.getPropertyValue('container-name') || '').trim();
  const containerNames = rawNames && rawNames !== 'none' ? rawNames.split(/\s+/) : [];
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  const borderL = parseFloat(cs.borderLeftWidth) || 0;
  const borderR = parseFloat(cs.borderRightWidth) || 0;
  const borderT = parseFloat(cs.borderTopWidth) || 0;
  const borderB = parseFloat(cs.borderBottomWidth) || 0;
  let width: number;
  let height: number;
  if (el.clientWidth > 0 || el.clientHeight > 0) {
    width = Math.max(0, el.clientWidth - padL - padR);
    height = Math.max(0, el.clientHeight - padT - padB);
  } else {
    const r = el.getBoundingClientRect();
    width = Math.max(0, r.width - borderL - borderR - padL - padR);
    height = Math.max(0, r.height - borderT - borderB - padT - padB);
  }
  const vertical = /^vertical-/i.test(cs.writingMode || '');
  const metrics: ContainerMetrics = {
    containerType,
    containerNames,
    width,
    height,
    inlineSize: vertical ? height : width,
    blockSize: vertical ? width : height,
    fontSize: parseFloat(cs.fontSize) || 16
  };
  cache.set(el, metrics);
  return metrics;
}

function findNearestContainer(
  el: Element,
  name: string,
  win: Window,
  cache: WeakMap<Element, ContainerMetrics>
): ContainerMetrics | null {
  let cur: Element | null = el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null);
  while (cur) {
    const m = readContainerMetrics(cur, win, cache);
    const isContainer = m.containerType !== '' && m.containerType !== 'normal';
    if (isContainer && (!name || m.containerNames.includes(name))) {
      return m;
    }
    cur = cur.parentElement ?? ((cur.getRootNode() as ShadowRoot).host ?? null);
  }
  return null;
}

function parseLengthPx(raw: string, containerFontSize: number, rootFontSize: number): number | null {
  const m = /^(-?\d*\.?\d+)(px|rem|em)?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  switch ((m[2] ?? '').toLowerCase()) {
    case 'px': return n;
    case '': return n === 0 ? 0 : null;
    case 'rem': return n * rootFontSize;
    case 'em': return n * containerFontSize;
    default: return null;
  }
}

function axisValueFor(feature: string, metrics: ContainerMetrics): { value: number; supportedByType: boolean } | null {
  const f = feature.toLowerCase();
  const hasSize = metrics.containerType.includes('size') && !metrics.containerType.includes('inline-size');
  const hasInline = hasSize || metrics.containerType.includes('inline-size');
  const isVertical = metrics.inlineSize !== metrics.width && metrics.blockSize === metrics.width;
  if (f === 'width') return { value: metrics.width, supportedByType: isVertical ? hasSize : hasInline };
  if (f === 'inline-size') return { value: metrics.inlineSize, supportedByType: hasInline };
  if (f === 'height') return { value: metrics.height, supportedByType: isVertical ? hasInline : hasSize };
  if (f === 'block-size') return { value: metrics.blockSize, supportedByType: hasSize };
  return null;
}

function compareOp(actual: number, op: string, target: number): boolean {
  switch (op) {
    case '>=': return actual >= target;
    case '>': return actual > target;
    case '<=': return actual <= target;
    case '<': return actual < target;
    case '=': return Math.abs(actual - target) < 0.01;
    default: return false;
  }
}

function evalSingleFeature(inner: string, metrics: ContainerMetrics, rootFontSize: number): QueryEval {
  const s = inner.trim();
  // Orientation / aspect-ratio (only when container-type: size)
  const orient = /^orientation\s*:\s*(portrait|landscape)$/i.exec(s);
  if (orient) {
    if (!metrics.containerType.includes('size') || metrics.containerType.includes('inline-size')) return 'no-match';
    const isPortrait = metrics.height >= metrics.width;
    return (orient[1]!.toLowerCase() === 'portrait') === isPortrait ? 'match' : 'no-match';
  }

  // Legacy min-/max-/exact feature:value
  const colon = /^(min-|max-)?(width|height|inline-size|block-size)\s*:\s*(.+)$/i.exec(s);
  if (colon) {
    const prefix = (colon[1] ?? '').toLowerCase();
    const axis = axisValueFor(colon[2]!, metrics);
    if (!axis) return 'unsupported';
    if (!axis.supportedByType) return 'no-match';
    const target = parseLengthPx(colon[3]!, metrics.fontSize, rootFontSize);
    if (target === null) return 'unsupported';
    if (prefix === 'min-') return axis.value >= target ? 'match' : 'no-match';
    if (prefix === 'max-') return axis.value <= target ? 'match' : 'no-match';
    return Math.abs(axis.value - target) < 0.01 ? 'match' : 'no-match';
  }

  // Range syntax: (A op1 feature op2 B) e.g. (300px <= width <= 600px)
  const range2 = /^(.+?)\s*(<=|<|>=|>)\s*(width|height|inline-size|block-size)\s*(<=|<|>=|>)\s*(.+)$/i.exec(s);
  if (range2) {
    const axis = axisValueFor(range2[3]!, metrics);
    if (!axis) return 'unsupported';
    if (!axis.supportedByType) return 'no-match';
    const leftVal = parseLengthPx(range2[1]!, metrics.fontSize, rootFontSize);
    const rightVal = parseLengthPx(range2[5]!, metrics.fontSize, rootFontSize);
    if (leftVal === null || rightVal === null) return 'unsupported';
    const flipOp: Record<string, string> = { '<=': '>=', '<': '>', '>=': '<=', '>': '<' };
    const ok1 = compareOp(axis.value, flipOp[range2[2]!]!, leftVal);
    const ok2 = compareOp(axis.value, range2[4]!, rightVal);
    return ok1 && ok2 ? 'match' : 'no-match';
  }

  // Range syntax: (feature op value)
  const range1 = /^(width|height|inline-size|block-size)\s*(<=|<|>=|>|=)\s*(.+)$/i.exec(s);
  if (range1) {
    const axis = axisValueFor(range1[1]!, metrics);
    if (!axis) return 'unsupported';
    if (!axis.supportedByType) return 'no-match';
    const val = parseLengthPx(range1[3]!, metrics.fontSize, rootFontSize);
    if (val === null) return 'unsupported';
    return compareOp(axis.value, range1[2]!, val) ? 'match' : 'no-match';
  }

  // Reversed range: (value op feature)
  const rev1 = /^(.+?)\s*(<=|<|>=|>|=)\s*(width|height|inline-size|block-size)$/i.exec(s);
  if (rev1) {
    const axis = axisValueFor(rev1[3]!, metrics);
    if (!axis) return 'unsupported';
    if (!axis.supportedByType) return 'no-match';
    const val = parseLengthPx(rev1[1]!, metrics.fontSize, rootFontSize);
    if (val === null) return 'unsupported';
    const flipOp: Record<string, string> = { '<=': '>=', '<': '>', '>=': '<=', '>': '<', '=': '=' };
    return compareOp(axis.value, flipOp[rev1[2]!]!, val) ? 'match' : 'no-match';
  }

  return 'unsupported';
}

function splitTopLevelKeyword(expr: string, kw: 'and' | 'or'): string[] {
  const out: string[] = [];
  let depth = 0;
  let last = 0;
  const s = expr.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const rest = s.slice(i);
      const re = kw === 'or' ? /^\s+or\s+/i : /^\s+and\s+/i;
      const m = re.exec(rest);
      if (m) {
        out.push(s.slice(last, i).trim());
        i += m[0].length - 1;
        last = i + 1;
      }
    }
  }
  out.push(s.slice(last).trim());
  return out;
}

function stripOuterParens(expr: string): string | null {
  const s = expr.trim();
  if (!s.startsWith('(') || !s.endsWith(')')) return null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    if (depth === 0 && i < s.length - 1) return null;
  }
  return depth === 0 ? s.slice(1, -1).trim() : null;
}

function evalContainerQueryExpr(expr: string, metrics: ContainerMetrics, rootFontSize: number): QueryEval {
  const trimmed = expr.trim();
  if (!trimmed) return 'unsupported';

  const orParts = splitTopLevelKeyword(trimmed, 'or');
  if (orParts.length > 1) {
    let sawUnsupported = false;
    for (const part of orParts) {
      const r = evalContainerQueryExpr(part, metrics, rootFontSize);
      if (r === 'match') return 'match';
      if (r === 'unsupported') sawUnsupported = true;
    }
    return sawUnsupported ? 'unsupported' : 'no-match';
  }

  const andParts = splitTopLevelKeyword(trimmed, 'and');
  if (andParts.length > 1) {
    let sawUnsupported = false;
    for (const part of andParts) {
      const r = evalContainerQueryExpr(part, metrics, rootFontSize);
      if (r === 'no-match') return 'no-match';
      if (r === 'unsupported') sawUnsupported = true;
    }
    return sawUnsupported ? 'unsupported' : 'match';
  }

  const notMatch = /^not\s+(.+)$/i.exec(trimmed);
  if (notMatch) {
    const inner = evalContainerQueryExpr(notMatch[1]!, metrics, rootFontSize);
    if (inner === 'unsupported') return 'unsupported';
    return inner === 'match' ? 'no-match' : 'match';
  }

  const inner = stripOuterParens(trimmed);
  if (inner !== null) {
    // If inner itself has and/or/not/parens, recurse; otherwise evaluate feature
    if (splitTopLevelKeyword(inner, 'or').length > 1 || splitTopLevelKeyword(inner, 'and').length > 1 || /^not\s+/i.test(inner) || inner.startsWith('(')) {
      return evalContainerQueryExpr(inner, metrics, rootFontSize);
    }
    return evalSingleFeature(inner, metrics, rootFontSize);
  }

  return 'unsupported';
}

function evaluateContainerStack(
  el: Element,
  containers: readonly ContainerCondition[],
  win: Window,
  rootFontSize: number,
  cache: WeakMap<Element, ContainerMetrics>
): QueryEval {
  for (const cond of containers) {
    const metrics = findNearestContainer(el, cond.name, win, cache);
    if (!metrics) return 'no-match';
    const res = evalContainerQueryExpr(cond.query, metrics, rootFontSize);
    if (res !== 'match') return res;
  }
  return 'match';
}

export interface MatchRulesOptions {
  /** Max time in ms per synchronous chunk before yielding (default 35 ms, clamped <= 40 ms). */
  chunkMs?: number;
  /** Optional custom async yield function (defaults to setTimeout(0)). */
  yieldFn?: () => Promise<void>;
  /** Optional element filter (used on capped pages to collect matches only for locked elements). */
  targetElements?: ReadonlySet<Element>;
}

const defaultYield = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const nowMs = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

function applyCollectedRule(
  root: Document | ShadowRoot,
  host: Element | null,
  item: CollectedCascadeRule,
  order: number,
  win: Window,
  rootFontSize: number,
  containerCache: WeakMap<Element, ContainerMetrics>,
  map: Map<Element, CascadeMatch[]>,
  targetElements?: ReadonlySet<Element>,
  pseudoMap?: Map<Element, Map<string, CascadeMatch[]>>
): void {
  const buildEntry = (el: Element, specificityValue: number): CascadeMatch | null => {
    if (targetElements && !targetElements.has(el)) return null;
    let unsupportedContainer = false;
    if (item.containers.length > 0) {
      const verdict = evaluateContainerStack(el, item.containers, win, rootFontSize, containerCache);
      if (verdict === 'no-match') return null;
      if (verdict === 'unsupported') unsupportedContainer = true;
    }
    return {
      style: item.rule.style,
      specificity: specificityValue,
      order,
      unlayered: item.unlayered,
      layerOrder: item.layerOrder,
      sheetId: item.sheetId,
      ...(item.sheetHref ? { sheetHref: item.sheetHref } : {}),
      ruleText: item.ruleText,
      ...(unsupportedContainer ? { unsupportedContainer: true } : {})
    };
  };

  const pushMatch = (el: Element, specificityValue: number) => {
    const entry = buildEntry(el, specificityValue);
    if (!entry) return;
    const list = map.get(el);
    if (list) list.push(entry);
    else map.set(el, [entry]);
  };

  const pushPseudoMatch = (el: Element, pseudoName: string, specificityValue: number) => {
    if (!pseudoMap || !canHostPseudoElement(el, pseudoName)) return;
    const entry = buildEntry(el, specificityValue);
    if (!entry) return;
    let byPseudo = pseudoMap.get(el);
    if (!byPseudo) {
      byPseudo = new Map<string, CascadeMatch[]>();
      pseudoMap.set(el, byPseudo);
    }
    const list = byPseudo.get(pseudoName);
    if (list) list.push(entry);
    else byPseudo.set(pseudoName, [entry]);
  };

  for (const part of item.rule.selectorText.split(/,(?![^(]*\))/).map(p => p.trim()).filter(Boolean)) {
    if (STATE_PSEUDO_CLASS.test(part)) continue;
    const pseudoMatch = PSEUDO_ELEMENT_TAIL.exec(part);
    if (pseudoMatch) {
      if (!pseudoMap) continue;
      const rawHost = pseudoMatch[1]!.trim();
      const pseudoName = pseudoMatch[2]!.toLowerCase();
      const hostSel = !rawHost || /[\s>+~]$/.test(rawHost) ? `${rawHost}*` : rawHost;
      if (host && /^:host(\(.*\))?$/.test(hostSel)) {
        const inner = /^:host\((.*)\)$/.exec(hostSel)?.[1];
        if (!inner || host.matches(inner)) pushPseudoMatch(host, pseudoName, specificity(part));
        continue;
      }
      let found: NodeListOf<Element>;
      try { found = root.querySelectorAll(hostSel); } catch { continue; }
      const spec = specificity(part);
      for (const el of Array.from(found)) pushPseudoMatch(el, pseudoName, spec);
      continue;
    }
    if (STATEFUL.test(part)) continue;
    if (host && /^:host(\(.*\))?$/.test(part)) {
      const inner = /^:host\((.*)\)$/.exec(part)?.[1];
      if (!inner || host.matches(inner)) pushMatch(host, specificity(part));
      continue;
    }
    let found: NodeListOf<Element>;
    try { found = root.querySelectorAll(part); } catch { continue; }
    const spec = specificity(part);
    for (const el of Array.from(found)) pushMatch(el, spec);
  }
}

/** Which rules match which elements in one tree (document or shadow root), synchronously. */
export function matchRules(root: Document | ShadowRoot, state: CascadeState): Map<Element, CascadeMatch[]> {
  const win = windowOf(root);
  const rules = collectCascadeRules(sheetsOfEntries(root), state, win);
  const map = new Map<Element, CascadeMatch[]>();
  const pseudoMap = state.collectPseudos ? (state.pseudoMatches ??= new Map<Element, Map<string, CascadeMatch[]>>()) : undefined;
  const host = isShadowRoot(root) ? root.host : null;
  const docEl = isShadowRoot(root) ? root.ownerDocument.documentElement : root.documentElement;
  const rootFontSize = docEl ? (parseFloat(win.getComputedStyle(docEl).fontSize) || 16) : 16;
  const containerCache = new WeakMap<Element, ContainerMetrics>();
  for (const item of rules) {
    const order = state.order++;
    applyCollectedRule(root, host, item, order, win, rootFontSize, containerCache, map, undefined, pseudoMap);
  }
  return map;
}

/** Async chunked version of matchRules: yields after <= 40 ms chunks so no main-thread task exceeds 50 ms. */
export async function matchRulesChunked(
  root: Document | ShadowRoot,
  state: CascadeState,
  options: MatchRulesOptions = {}
): Promise<Map<Element, CascadeMatch[]>> {
  const chunkMs = Math.min(40, Math.max(1, options.chunkMs ?? 35));
  const yieldFn = options.yieldFn ?? defaultYield;
  const win = windowOf(root);
  const rules = collectCascadeRules(sheetsOfEntries(root), state, win);
  const map = new Map<Element, CascadeMatch[]>();
  const pseudoMap = state.collectPseudos ? (state.pseudoMatches ??= new Map<Element, Map<string, CascadeMatch[]>>()) : undefined;
  const host = isShadowRoot(root) ? root.host : null;
  const docEl = isShadowRoot(root) ? root.ownerDocument.documentElement : root.documentElement;
  const rootFontSize = docEl ? (parseFloat(win.getComputedStyle(docEl).fontSize) || 16) : 16;
  const containerCache = new WeakMap<Element, ContainerMetrics>();

  let chunkStart = nowMs();
  for (const item of rules) {
    if (nowMs() - chunkStart >= chunkMs) {
      await yieldFn();
      chunkStart = nowMs();
    }
    const order = state.order++;
    applyCollectedRule(root, host, item, order, win, rootFontSize, containerCache, map, options.targetElements, pseudoMap);
  }
  return map;
}

interface CascadeCandidate {
  value: string;
  ambiguous: boolean;
  unsupportedContainer: boolean;
  important: boolean;
  inline: boolean;
  unlayered: boolean;
  layerOrder: readonly number[];
  specificity: number;
  order: number;
  match?: CascadeMatch;
}

function compareCascadeCandidates(a: CascadeCandidate, b: CascadeCandidate): number {
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.inline !== b.inline) return a.inline ? 1 : -1;
  if (!a.inline && !b.inline) {
    const layerCmp = compareLayerOrder(a.layerOrder, b.layerOrder);
    if (layerCmp !== 0) {
      // CSS Cascade Level 5: normal unlayered > later layer > earlier layer; !important reverses layer order
      return a.important ? -layerCmp : layerCmp;
    }
  }
  if (a.specificity !== b.specificity) return a.specificity - b.specificity;
  return a.order - b.order;
}

export type AuthoredValueResult =
  | {
      status: 'declared';
      value: string;
      match?: CascadeMatch;
      inline?: boolean;
      /** An `initial` on an inherited property that shows another value than the parent (or slot) shows. */
      differsFromParent?: boolean;
    }
  | { status: 'none' }
  | { status: 'unreadable' };

interface ResolvedAuthoredDetailed {
  result: AuthoredValueResult;
  candidateCount: number;
  overridesAnother: boolean;
}

const NON_INHERITED_SHORTHAND_INITIAL_VALUES: Readonly<Record<string, string>> = {
  'background-image': 'none',
  'background-position-x': '0%',
  'background-position-y': '0%',
  'background-size': 'auto',
  'background-repeat': 'repeat',
  'background-attachment': 'scroll',
  'background-origin': 'padding-box',
  'background-clip': 'border-box',
  'border-image-source': 'none',
  'border-image-slice': '100%',
  'border-image-width': '1',
  'border-image-outset': '0',
  'border-image-repeat': 'stretch',
  'animation-delay': '0s',
  'animation-direction': 'normal',
  'animation-duration': 'auto',
  'animation-fill-mode': 'none',
  'animation-iteration-count': '1',
  'animation-name': 'none',
  'animation-play-state': 'running',
  'animation-range-end': 'normal',
  'animation-range-start': 'normal',
  'animation-timeline': 'auto',
  'animation-timing-function': 'ease',
  'grid-auto-flow': 'row',
  'grid-auto-columns': 'auto',
  'grid-auto-rows': 'auto',
  'mask-image': 'none',
  '-webkit-mask-position-x': '0%',
  '-webkit-mask-position-y': '0%',
  'mask-size': 'auto',
  'mask-repeat': 'repeat',
  'mask-origin': 'border-box',
  'mask-clip': 'border-box',
  'mask-composite': 'add',
  'mask-mode': 'match-source',
  'offset-position': 'normal',
  'offset-path': 'none',
  'offset-distance': '0px',
  'offset-rotate': 'auto',
  'offset-anchor': 'auto',
  'column-width': 'auto',
  'column-count': 'auto',
  'column-height': 'auto',
  'column-wrap': 'auto',
  'scroll-timeline-name': 'none',
  'scroll-timeline-axis': 'block',
  'view-timeline-name': 'none',
  'view-timeline-axis': 'block',
  'view-timeline-inset': 'auto',
  'position-try-order': 'normal',
  'position-try-fallbacks': 'none',
  'text-box-trim': 'none'
};

// Inherited, so a default only changes nothing when the parent shows it too. white-space-collapse and
// text-wrap-mode are left out: the browser's own styles set them on pre, textarea and others.
const INHERITED_SHORTHAND_INITIAL_VALUES: Readonly<Record<string, string>> = {
  'text-box-edge': 'auto',
  'font-feature-settings': 'normal',
  'font-kerning': 'auto',
  'font-language-override': 'normal',
  'font-optical-sizing': 'auto',
  'font-size-adjust': 'none',
  'font-stretch': 'normal',
  'font-variant-alternates': 'normal',
  'font-variant-caps': 'normal',
  'font-variant-east-asian': 'normal',
  'font-variant-emoji': 'normal',
  'font-variant-ligatures': 'normal',
  'font-variant-numeric': 'normal',
  'font-variant-position': 'normal',
  'font-variation-settings': 'normal'
};

// Inherited properties outside the tables above. An `initial` on one of them changes nothing only when
// the parent (or slot) shows the same value; otherwise the element stops inheriting (Lucas, 10 Dec).
const INHERITED_PROPERTIES: ReadonlySet<string> = new Set([
  'accent-color', 'border-collapse', 'border-spacing', 'caption-side', 'caret-color', 'caret-shape',
  'clip-rule', 'color', 'color-interpolation', 'color-interpolation-filters', 'color-scheme', 'cursor',
  'direction', 'dominant-baseline', 'empty-cells', 'fill', 'fill-opacity', 'fill-rule', 'font-family',
  'font-palette', 'font-size', 'font-style', 'font-synthesis-position', 'font-synthesis-small-caps',
  'font-synthesis-style', 'font-synthesis-weight', 'font-weight', 'forced-color-adjust', 'hyphenate-character',
  'hyphenate-limit-chars', 'hyphens', 'image-orientation', 'image-rendering', 'letter-spacing', 'line-break',
  'line-height', 'list-style-image', 'list-style-position', 'list-style-type', 'marker-end', 'marker-mid',
  'marker-start', 'math-depth', 'math-shift', 'math-style', 'orphans', 'overflow-wrap', 'paint-order',
  'pointer-events', 'print-color-adjust', 'quotes', 'ruby-align', 'ruby-position', 'shape-rendering', 'stroke',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  'stroke-opacity', 'stroke-width', 'tab-size', 'text-align', 'text-align-last', 'text-anchor',
  'text-autospace', 'text-combine-upright', 'text-decoration-skip-ink', 'text-emphasis-color',
  'text-emphasis-position', 'text-emphasis-style', 'text-indent', 'text-justify', 'text-orientation',
  'text-rendering', 'text-shadow', 'text-size-adjust', 'text-spacing-trim', 'text-transform',
  'text-underline-offset', 'text-underline-position', 'text-wrap-mode', 'text-wrap-style', 'visibility',
  'white-space-collapse', 'widows', 'word-break', 'word-spacing', 'writing-mode', '-webkit-text-fill-color',
  '-webkit-text-stroke-color', '-webkit-text-stroke-width', '-webkit-text-security', '-webkit-tap-highlight-color'
]);

/** An `initial` on an inherited property outside the reset tables, which needs the parent to decide. */
function isInheritedInitialReset(prop: string, value: string): boolean {
  return value.trim().toLowerCase() === 'initial'
    && INHERITED_SHORTHAND_INITIAL_VALUES[prop] === undefined
    && INHERITED_PROPERTIES.has(prop);
}

function isImplicitResetValue(prop: string, value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower === 'initial'
    || NON_INHERITED_SHORTHAND_INITIAL_VALUES[prop] === lower
    || INHERITED_SHORTHAND_INITIAL_VALUES[prop] === lower;
}

function shouldSkipImplicitReset(
  el: Element | null,
  prop: string,
  value: string,
  getParentCS: () => CSSStyleDeclaration | null
): boolean {
  const lower = value.trim().toLowerCase();
  const inheritedDefault = INHERITED_SHORTHAND_INITIAL_VALUES[prop];
  if (inheritedDefault !== undefined) {
    if (lower !== inheritedDefault && lower !== 'initial') return false;
    if (!el) return false;
    const parentCS = getParentCS();
    if (!parentCS) {
      return el === el.ownerDocument?.documentElement;
    }
    const inherited = parentCS.getPropertyValue(prop).trim().toLowerCase();
    if (!inherited) return false;
    if (prop === 'font-stretch') {
      return inherited === 'normal' || inherited === '100%';
    }
    return inherited === inheritedDefault;
  }
  return lower === 'initial' || NON_INHERITED_SHORTHAND_INITIAL_VALUES[prop] === lower;
}

function resolveAuthoredValueDetailed(
  el: Element | null,
  prop: string,
  matches: readonly CascadeMatch[],
  options: { allReadable?: boolean } = {}
): ResolvedAuthoredDetailed {
  const candidates: CascadeCandidate[] = [];
  const inlineStyle = el ? (el as HTMLElement).style : undefined;
  if (inlineStyle) {
    const d = declaredDetailed(inlineStyle, prop);
    if (d) {
      candidates.push({
        value: d.status === 'declared' ? d.value : '',
        ambiguous: d.status === 'ambiguous',
        unsupportedContainer: false,
        important: d.important,
        inline: true,
        unlayered: true,
        layerOrder: [Infinity],
        specificity: Number.MAX_SAFE_INTEGER,
        order: Number.MAX_SAFE_INTEGER
      });
    }
  }

  for (const m of matches) {
    const d = declaredDetailed(m.style, prop);
    if (!d) continue;
    candidates.push({
      value: d.status === 'declared' ? d.value : '',
      ambiguous: d.status === 'ambiguous',
      unsupportedContainer: Boolean(m.unsupportedContainer),
      important: d.important,
      inline: false,
      unlayered: m.unlayered ?? true,
      layerOrder: m.layerOrder ?? [Infinity],
      specificity: m.specificity,
      order: m.order,
      match: m
    });
  }

  if (candidates.length === 0) {
    return {
      result: options.allReadable === false ? { status: 'unreadable' } : { status: 'none' },
      candidateCount: 0,
      overridesAnother: false
    };
  }

  candidates.sort((a, b) => compareCascadeCandidates(b, a));
  const winner = candidates[0]!;
  // A winning `initial` (or a shorthand's reset-only default from the tables above) is kept when it
  // overrides a non-default declaration from another rule or inline style.
  const overridesAnother = candidates.some(
    c =>
      c !== winner
      && (c.inline !== winner.inline || c.match?.style !== winner.match?.style)
      && (c.ambiguous || c.unsupportedContainer || !isImplicitResetValue(prop, c.value))
  );
  if (winner.ambiguous || winner.unsupportedContainer) {
    return { result: { status: 'unreadable' }, candidateCount: candidates.length, overridesAnother };
  }
  return {
    result: {
      status: 'declared',
      value: winner.value,
      ...(winner.match ? { match: winner.match } : {}),
      ...(winner.inline ? { inline: true } : {})
    },
    candidateCount: candidates.length,
    overridesAnother
  };
}

/**
 * Resolve the winning declared value of a property for an element with CSS Cascade Level 5
 * (@layer order, !important reversal, inline style, specificity, source order) and readability status.
 */
export function resolveAuthoredValue(
  el: Element | null,
  prop: string,
  matches: readonly CascadeMatch[],
  options: { allReadable?: boolean } = {}
): AuthoredValueResult {
  return resolveAuthoredValueDetailed(el, prop, matches, options).result;
}

/** The winning declared value of a property for an element: inline style, then the cascade. */
export function authoredValue(el: Element, prop: string, matches: readonly CascadeMatch[]): string | null {
  const res = resolveAuthoredValue(el, prop, matches);
  return res.status === 'declared' ? res.value : null;
}

/** Collect and resolve all `--*` custom properties declared directly on an element (inline + matched rules). */
export function declaredCustomProperties(
  el: Element,
  matches: readonly CascadeMatch[],
  options: { allReadable?: boolean } = {}
): Record<string, AuthoredValueResult> {
  const names = new Set<string>();
  const inlineStyle = (el as HTMLElement).style;
  if (inlineStyle) {
    for (let i = 0; i < inlineStyle.length; i++) {
      const name = inlineStyle[i]!;
      if (name.startsWith('--')) names.add(name);
    }
  }
  for (const m of matches) {
    for (let i = 0; i < m.style.length; i++) {
      const name = m.style[i]!;
      if (name.startsWith('--')) names.add(name);
    }
  }
  const out: Record<string, AuthoredValueResult> = {};
  for (const name of [...names].sort()) {
    const res = resolveAuthoredValue(el, name, matches, options);
    if (res.status !== 'none') out[name] = res;
  }
  return out;
}

/**
 * Collect and resolve winning declarations for all non-skipped CSS properties declared on `el`
 * / `matches`, mapping shorthands to longhands before filtering against `skipProps`.
 * Pass `el = null` when resolving pseudo-element declarations so host inline styles are excluded.
 */
export function collectUntracedProperties(
  el: Element | null,
  matches: readonly CascadeMatch[],
  options: {
    skipProps: ReadonlySet<string>;
    allReadable?: boolean;
    pseudoName?: string;
  }
): Record<string, AuthoredValueResult> {
  const resolveOpts = options.allReadable !== undefined ? { allReadable: options.allReadable } : undefined;
  if (options.pseudoName === '::before' || options.pseudoName === '::after') {
    const contentCheck = resolveAuthoredValueDetailed(null, 'content', matches, resolveOpts);
    if (contentCheck.candidateCount === 0 || contentCheck.result.status === 'none') return {};
    if (contentCheck.result.status === 'declared') {
      const contentVal = contentCheck.result.value.trim().toLowerCase();
      if (contentVal === 'none' || contentVal === 'normal') return {};
      if (contentVal === 'initial' && !contentCheck.overridesAnother) return {};
    }
  }

  const candidates = new Set<string>();
  const addFromStyle = (style: CSSStyleDeclaration) => {
    for (let i = 0; i < style.length; i++) {
      const name = style[i]!.toLowerCase();
      if (!name || name.startsWith('--')) continue;
      const expanded = CSS_SHORTHAND_LONGHANDS[name];
      if (expanded) {
        let addedAnyLonghand = false;
        let allKnownSkipped = true;
        for (const lh of expanded) {
          if (options.skipProps.has(lh)) continue;
          allKnownSkipped = false;
          if (declaredDetailed(style, lh)) {
            candidates.add(lh);
            addedAnyLonghand = true;
          }
        }
        if (!allKnownSkipped && !addedAnyLonghand && !options.skipProps.has(name)) {
          if (name === 'background' && backgroundColorPart(style.getPropertyValue(name).trim())) {
            continue;
          }
          candidates.add(name);
        }
        continue;
      }
      if (!options.skipProps.has(name)) {
        candidates.add(name);
      }
    }
  };

  const inlineStyle = el ? (el as HTMLElement).style : undefined;
  if (inlineStyle) addFromStyle(inlineStyle);
  for (const m of matches) addFromStyle(m.style);

  let parentCSLoaded = false;
  let parentCS: CSSStyleDeclaration | null = null;
  const getParentCS = (): CSSStyleDeclaration | null => {
    if (parentCSLoaded) return parentCS;
    parentCSLoaded = true;
    if (!el) return null;
    // Inheritance follows the flat tree: a slotted element inherits from its slot, not its host.
    const rootNode = el.getRootNode();
    const parent = el.assignedSlot ?? el.parentElement ?? (isShadowRoot(rootNode) ? rootNode.host : null);
    if (!parent) return null;
    const win = parent.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
    if (!win || typeof win.getComputedStyle !== 'function') return null;
    parentCS = win.getComputedStyle(parent);
    return parentCS;
  };

  let ownCS: CSSStyleDeclaration | null | undefined;
  const getOwnCS = (): CSSStyleDeclaration | null => {
    if (ownCS !== undefined) return ownCS;
    const win = el?.ownerDocument?.defaultView ?? null;
    ownCS = el && win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
    return ownCS;
  };
  /** True when the element shows another value for an inherited property than its parent (or slot) shows. */
  const differsFromParent = (prop: string): boolean => {
    const parent = getParentCS();
    const own = getOwnCS();
    if (!parent || !own) return false;
    return own.getPropertyValue(prop).trim() !== parent.getPropertyValue(prop).trim();
  };

  const out: Record<string, AuthoredValueResult> = {};
  for (const prop of [...candidates].sort()) {
    const { result: res, overridesAnother } = resolveAuthoredValueDetailed(el, prop, matches, resolveOpts);
    if (res.status === 'none') continue;
    if (res.status === 'declared' && isInheritedInitialReset(prop, res.value)) {
      if (differsFromParent(prop)) {
        out[prop] = { ...res, differsFromParent: true };
        continue;
      }
      if (!overridesAnother) continue;
      out[prop] = res;
      continue;
    }
    if (res.status === 'declared' && !overridesAnother && shouldSkipImplicitReset(el, prop, res.value, getParentCS)) continue;
    out[prop] = res;
  }
  return out;
}

export { collectRules, sheetsOf, STATEFUL };
