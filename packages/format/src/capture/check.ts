/**
 * The design check (v0.3): a built component compared with its design file, part by part. Both are
 * component files read with readComponentFile, so the same formatter wrote both sides; values are
 * compared by meaning, not text: lengths in px within half a pixel (rem at the root font size),
 * colors by colorKey (any notation), times in ms, functions argument by argument. Each difference
 * is one sentence a person can pin on the element as a feedback note. Pure and browser-safe.
 */
import { z } from 'zod';
import { colorKey, formatShadow, isFlowAlignmentProperty, isNothingStyleValue, normalizeFlowAlignment } from './values.js';
import { oneLine, UI_DATA_LINE } from '../untrusted.js';
import type { ComponentSpec, SpecChange, SpecCheck, SpecMotion, SpecPart, SpecState, SpecStyle, SpecVariant, ComponentStateName } from './read.js';

export { isNothingStyleValue, normalizeFlowAlignment };

export const CHECK_KINDS = ['style', 'token', 'part', 'state', 'motion', 'accessibility'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export interface CheckDifference {
  kind: CheckKind;
  /** The part, named as the design file names it ("container", "label", "icon"). */
  part: string;
  /** For a state's change: the state. */
  state?: ComponentStateName;
  /** The CSS property; for motion "transition background-color"; for accessibility the check ("text contrast"). */
  property: string;
  /** As the design file writes it (with its token), or "not set" / "no change" / "none". */
  expected: string;
  /** As the built component's file writes it. */
  actual: string;
  /** The note, as a person would write it on the element. */
  comment: string;
  /** Accessibility that got worse: high; a value that differs: medium; something extra, or a token not used: low. */
  priority: 'high' | 'medium' | 'low';
}

export interface CheckResult {
  /** The design's name and source, as its file says. */
  design: { name: string; type: string; source: string };
  /** Variant row label from `## Variants` that this component was checked against, if any. */
  variant?: string;
  /** Every value compared that matched ("container background-color", "hover: container background-color"). */
  matches: string[];
  differences: CheckDifference[];
}

export interface CheckOptions {
  /** Half a pixel by default: a rendered 12.4px is the design's 12px. */
  tolerancePx?: number;
  /** For rem values (a file written with the rem setting). Default 16. */
  rootFontSize?: number;
  /**
   * Custom properties the built page defines. When the design sets a value through one of them and
   * the built component gets the same value without it, the check says to use the token.
   */
  knownTokens?: readonly string[];
  /** When true, accessibility levels are compared strictly symmetrically (for compareComponentFiles). */
  symmetricAccessibility?: boolean;
  /** Bound Figma layer `{ fileKey, nodeId }` to match its exact `## Variants` row when checking one instance. */
  variantLayer?: { fileKey?: string; nodeId: string };
  /** Built non-container part names whose `text-align` came from inheritance rather than a declaration on that element. */
  inheritedTextAlignParts?: ReadonlySet<string> | readonly string[];
}

/** Tokens of a value at the top level: words and commas, with function calls kept whole. */
function tokens(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  const flush = () => { if (cur) out.push(cur); cur = ''; };
  for (const c of text.trim()) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(c)) { flush(); continue; }
    if (depth === 0 && c === ',') { flush(); out.push(','); continue; }
    cur += c;
  }
  flush();
  return out;
}

type Num = { n: number; kind: 'length' | 'em' | 'time' | 'angle' | 'percent' | 'viewport' | 'number'; unit?: string };
function numberOf(token: string, root: number): Num | null {
  const m = /^(-?\d*\.?\d+)(px|rem|em|ms|s|deg|%|dvw|dvh|svw|svh|lvw|lvh|vw|vh)?$/.exec(token);
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case 'px': return { n, kind: 'length' };
    case 'rem': return { n: n * root, kind: 'length' };
    case 'em': return { n, kind: 'em' };
    case 'ms': return { n, kind: 'time' };
    case 's': return { n: n * 1000, kind: 'time' };
    case 'deg': return { n, kind: 'angle' };
    case '%': return { n, kind: 'percent' };
    case 'vw': case 'vh': case 'dvw': case 'dvh': case 'svw': case 'svh': case 'lvw': case 'lvh':
      return { n, kind: 'viewport', unit: m[2] };
    default: return { n, kind: 'number' };
  }
}

const FUNCTION = /^([a-zA-Z-]+)\((.*)\)$/;
/** Color functions are compared as colors, not argument by argument. */
const COLOR_FUNCTION = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)$/i;

function sameToken(a: string, b: string, o: Required<Pick<CheckOptions, 'tolerancePx' | 'rootFontSize'>>): boolean {
  if (a === b) return true;
  const x = numberOf(a, o.rootFontSize);
  const y = numberOf(b, o.rootFontSize);
  if (x && y) {
    // A bare 0 is a length of 0
    const kx = x.kind === 'number' && x.n === 0 ? y.kind : x.kind;
    const ky = y.kind === 'number' && y.n === 0 ? x.kind : y.kind;
    if (kx !== ky) return false;
    if (kx === 'viewport' && x.unit !== y.unit) return false;
    const tolerance = kx === 'length' ? o.tolerancePx : kx === 'em' ? 0.01 : kx === 'time' ? 0.5 : 0.01;
    return Math.abs(x.n - y.n) <= tolerance;
  }
  const fa = FUNCTION.exec(a);
  const fb = FUNCTION.exec(b);
  if (fa && fb && !COLOR_FUNCTION.test(fa[1]!) && !COLOR_FUNCTION.test(fb[1]!)) {
    return fa[1]!.toLowerCase() === fb[1]!.toLowerCase() && sameList(tokens(fa[2]!), tokens(fb[2]!), o);
  }
  const ca = colorKey(a);
  const cb = colorKey(b);
  if (ca && cb) return ca === cb;
  const plain = (t: string) => t.replace(/^["']|["']$/g, '').toLowerCase();
  return plain(a) === plain(b);
}

const sameList = (a: string[], b: string[], o: Required<Pick<CheckOptions, 'tolerancePx' | 'rootFontSize'>>) =>
  a.length === b.length && a.every((t, i) => sameToken(t, b[i]!, o));

function parseShadowLayers(layerTokens: string[], rootFontSize: number) {
  const groups: string[][] = [[]];
  for (const t of layerTokens) {
    if (t === ',') groups.push([]);
    else groups[groups.length - 1]!.push(t);
  }
  return groups.filter(g => g.length > 0).map(group => {
    let inset = false;
    let color = '';
    const lengths: number[] = [];
    for (const token of group) {
      if (token.toLowerCase() === 'inset') {
        inset = true;
        continue;
      }
      const ck = colorKey(token);
      if (ck) {
        color = ck;
        continue;
      }
      const num = numberOf(token, rootFontSize);
      if (num && (num.kind === 'length' || (num.kind === 'number' && num.n === 0))) {
        lengths.push(num.n);
        continue;
      }
      color = token.toLowerCase();
    }
    while (lengths.length < 4) lengths.push(0);
    return { inset, color, lengths };
  });
}

export function sameShadow(a: string, b: string, options: CheckOptions = {}): boolean {
  const o = { tolerancePx: options.tolerancePx ?? 0.5, rootFontSize: options.rootFontSize ?? 16 };
  if (a.trim() === b.trim()) return true;
  if (a.trim() === 'none' || b.trim() === 'none') return a.trim() === b.trim();
  const aLayers = parseShadowLayers(tokens(a), o.rootFontSize);
  const bLayers = parseShadowLayers(tokens(b), o.rootFontSize);
  if (aLayers.length !== bLayers.length) return false;
  return aLayers.every((al, i) => {
    const bl = bLayers[i]!;
    if (al.inset !== bl.inset) return false;
    if (al.color !== bl.color && !sameToken(al.color, bl.color, o)) return false;
    return al.lengths.every((len, li) => Math.abs(len - bl.lengths[li]!) <= o.tolerancePx);
  });
}

/** The first font in a family list, as people name it: "Inter" for `"Inter", system-ui, sans-serif`. */
export const firstFamily = (value: string) => (value.split(',')[0] ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase();

/** Do two written values mean the same? Font families compare by their first font; alignment flow-* matches flex-*. */
export function sameValue(property: string, a: string, b: string, options: CheckOptions = {}): boolean {
  const o = { tolerancePx: options.tolerancePx ?? 0.5, rootFontSize: options.rootFontSize ?? 16 };
  if (property === 'font-family') return firstFamily(a) === firstFamily(b);
  if (property === 'box-shadow') return sameShadow(a, b, o);
  let na = normalizeFlowAlignment(property, a.trim());
  let nb = normalizeFlowAlignment(property, b.trim());
  if (isFlowAlignmentProperty(property)) {
    const modRx = /^(safe|unsafe)\s+/i;
    const ma = modRx.exec(na);
    const mb = modRx.exec(nb);
    if (!ma || !mb || ma[1]!.toLowerCase() === mb[1]!.toLowerCase()) {
      na = na.replace(modRx, '');
      nb = nb.replace(modRx, '');
    }
  }
  if (isNothingStyleValue(property, na) && isNothingStyleValue(property, nb)) return true;
  return sameList(tokens(na), tokens(nb), o);
}

const withToken = (value: string, token?: string) => (token ? `${value} (${token})` : value);
/** "its background-color" for the container (the note sits on it), "the label's color" for a part. */
const subject = (part: string, property: string) => (part === 'container' ? `its ${property}` : `the ${part}'s ${property}`);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

/** Main axis for a non-wrapping flex container (`row` or `column`), or null for grid / wrapped flex / non-flex. */
export function flexMainAxisWithoutWrap(
  design: Pick<SpecPart, 'element' | 'styles'>,
  built: Pick<SpecPart, 'element' | 'styles'>
): 'row' | 'column' | null {
  const find = (prop: string) =>
    design.styles.find(s => s.property === prop)?.value.trim().toLowerCase()
    ?? built.styles.find(s => s.property === prop)?.value.trim().toLowerCase();
  const display = find('display') ?? '';
  const flexDir = find('flex-direction');
  const isFlex =
    display === 'flex'
    || display === 'inline-flex'
    || (!display && (/\bflex\b/i.test(design.element) || /\bflex\b/i.test(built.element) || Boolean(flexDir)));
  if (!isFlex) return null;
  const wrap = find('flex-wrap') ?? 'nowrap';
  if (wrap === 'wrap' || wrap === 'wrap-reverse') return null;
  return flexDir === 'column' || flexDir === 'column-reverse' ? 'column' : 'row';
}

/** Expand `gap` into axis gaps (`row-gap`, `column-gap`) and drop cross-axis gap for non-wrapping flex. */
export function expandStylesForCompare(
  styles: readonly SpecStyle[],
  flexAxis: 'row' | 'column' | null
): SpecStyle[] {
  const out: SpecStyle[] = [];
  const hasExplicitRowGap = styles.some(s => s.property === 'row-gap');
  const hasExplicitColGap = styles.some(s => s.property === 'column-gap');
  for (const s of styles) {
    if (s.property === 'gap') {
      const parts = tokens(s.value);
      const rowVal = parts[0] ?? s.value;
      const colVal = parts[1] ?? rowVal;
      const sharedToken = parts.length <= 1 ? s.token : undefined;
      if (!hasExplicitRowGap) out.push({ property: 'row-gap', value: rowVal, ...(sharedToken ? { token: sharedToken } : {}) });
      if (!hasExplicitColGap) out.push({ property: 'column-gap', value: colVal, ...(sharedToken ? { token: sharedToken } : {}) });
    } else {
      out.push(s);
    }
  }
  if (flexAxis === 'column') return out.filter(s => s.property !== 'column-gap');
  if (flexAxis === 'row') return out.filter(s => s.property !== 'row-gap');
  return out;
}

/** Size, position, transform, translate, and padding-* properties compared as normalized declared cascade strings. */
export const DECLARED_STRING_STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'position', 'top', 'right', 'bottom', 'left', 'inset', 'inset-block', 'inset-inline',
  'inset-block-start', 'inset-block-end', 'inset-inline-start', 'inset-inline-end',
  'z-index', 'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-template', 'grid',
  'flex-grow', 'flex-shrink', 'flex-basis',
  'transform', 'translate',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'padding-block', 'padding-inline', 'padding-block-start', 'padding-block-end', 'padding-inline-start', 'padding-inline-end'
]);

export interface StyleMapDiff {
  property: string;
  before: string;
  after: string;
}

export interface CompareStyleMapsOptions extends CheckOptions {
  /** Optional element tag/class hint for flexMainAxisWithoutWrap. */
  element?: string;
  /** Optional property allowlist (defaults to all keys present after gap expansion). */
  properties?: readonly string[];
  /** Override properties compared as declared cascade strings. */
  declaredStringProperties?: ReadonlySet<string>;
}

const normalizeDeclaredString = (value: string): string => value.trim().replace(/\s+/g, ' ');

/**
 * Compare two raw CSS property maps (`Record<string, string>`), reusing On spec's `gap` expansion
 * and semantic value comparison (`sameValue`, `sameShadow`, `firstFamily`, `normalizeFlowAlignment`).
 * Size/position/`transform`/`translate`/`padding-*` properties compare as normalized declared strings;
 * all other properties compare by meaning via `sameValue` (with transparent `box-shadow` layers normalized).
 */
export function compareStyleMaps(
  beforeStyles: Readonly<Record<string, string>>,
  afterStyles: Readonly<Record<string, string>>,
  options: CompareStyleMapsOptions = {}
): StyleMapDiff[] {
  if (beforeStyles === afterStyles) return [];
  const bKeys = Object.keys(beforeStyles);
  const aKeys = Object.keys(afterStyles);
  if (bKeys.length === aKeys.length) {
    let equal = true;
    for (let i = 0; i < bKeys.length; i++) {
      const k = bKeys[i]!;
      if (!Object.prototype.hasOwnProperty.call(afterStyles, k) || beforeStyles[k] !== afterStyles[k]) {
        equal = false;
        break;
      }
    }
    if (equal) return [];
  }

  const toList = (map: Readonly<Record<string, string>>): SpecStyle[] =>
    Object.entries(map)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .map(([property, value]) => ({ property, value }));

  const beforeRaw = toList(beforeStyles);
  const afterRaw = toList(afterStyles);
  const element = options.element ?? '';
  const flexAxis = flexMainAxisWithoutWrap({ element, styles: beforeRaw }, { element, styles: afterRaw });
  const beforeExpanded = expandStylesForCompare(beforeRaw, flexAxis);
  const afterExpanded = expandStylesForCompare(afterRaw, flexAxis);

  const beforeMap = new Map(beforeExpanded.map(s => [s.property, s.value]));
  const afterMap = new Map(afterExpanded.map(s => [s.property, s.value]));

  let propList: string[];
  if (options.properties) {
    const expanded = new Set<string>();
    for (const p of options.properties) {
      if (p === 'gap') {
        if (flexAxis !== 'row') expanded.add('row-gap');
        if (flexAxis !== 'column') expanded.add('column-gap');
      } else {
        expanded.add(p);
      }
    }
    propList = [...expanded];
  } else {
    propList = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];
  }

  const declaredProps = options.declaredStringProperties ?? DECLARED_STRING_STYLE_PROPERTIES;
  const diffs: StyleMapDiff[] = [];

  for (const prop of propList) {
    const a = beforeMap.get(prop) ?? '';
    const b = afterMap.get(prop) ?? '';
    if (declaredProps.has(prop)) {
      if (normalizeDeclaredString(a) !== normalizeDeclaredString(b)) {
        diffs.push({ property: prop, before: a, after: b });
      }
      continue;
    }
    if (prop === 'box-shadow') {
      const sa = a ? formatShadow(a) : 'none';
      const sb = b ? formatShadow(b) : 'none';
      if (!sameShadow(sa, sb, options)) {
        diffs.push({ property: prop, before: a, after: b });
      }
      continue;
    }
    if (!sameValue(prop, a, b, options)) {
      diffs.push({ property: prop, before: a, after: b });
    }
  }

  return diffs;
}

interface ComparePartContext {
  inferredContainerTextAlign?: string;
  builtPartName?: string;
  inheritedTextAlign?: ReadonlySet<string>;
  builtContainerTextAlign?: string;
}

function compareStyles(
  design: SpecPart,
  built: SpecPart,
  o: CheckOptions,
  out: CheckResult,
  ctx: ComparePartContext = {}
): void {
  const known = new Set(o.knownTokens ?? []);
  const flexAxis = flexMainAxisWithoutWrap(design, built);
  const designStyles = expandStylesForCompare(design.styles, flexAxis);
  const builtStyles = expandStylesForCompare(built.styles, flexAxis);

  for (const want of designStyles) {
    const have = builtStyles.find(s => s.property === want.property);
    const label = `${design.part} ${want.property}`;
    if (!have) {
      if (isNothingStyleValue(want.property, want.value)) {
        continue;
      }
      out.differences.push({
        kind: 'style', part: design.part, property: want.property, expected: withToken(want.value, want.token), actual: 'not set',
        comment: `${capital(subject(design.part, want.property))} is not set; the design says ${withToken(want.value, want.token)}.`, priority: 'medium'
      });
      continue;
    }
    if (!sameValue(want.property, want.value, have.value, o)) {
      out.differences.push({
        kind: 'style', part: design.part, property: want.property, expected: withToken(want.value, want.token), actual: withToken(have.value, have.token),
        comment: `${capital(subject(design.part, want.property))} is ${withToken(have.value, have.token)}; the design says ${withToken(want.value, want.token)}.`, priority: 'medium'
      });
      continue;
    }
    // The same value, but hard-coded where the design uses a token this page defines too
    if (want.token && have.token !== want.token && known.has(want.token)) {
      out.differences.push({
        kind: 'token', part: design.part, property: want.property, expected: withToken(want.value, want.token), actual: withToken(have.value, have.token),
        comment: `${capital(subject(design.part, want.property))} is ${withToken(have.value, have.token)}, the right value; the design sets it with ${want.token}, which this page defines too: use var(${want.token}).`, priority: 'low'
      });
      continue;
    }
    out.matches.push(label);
  }
  for (const extra of builtStyles.filter(s => !designStyles.some(d => d.property === s.property))) {
    if (isNothingStyleValue(extra.property, extra.value)) continue;
    if (extra.property === 'text-align') {
      if (design.part === 'container' && ctx.inferredContainerTextAlign && sameValue('text-align', ctx.inferredContainerTextAlign, extra.value, o)) {
        out.matches.push(`${design.part} text-align`);
        continue;
      }
      if (design.part !== 'container') {
        const partKey = ctx.builtPartName ?? design.part;
        const isInherited = ctx.inheritedTextAlign
          ? ctx.inheritedTextAlign.has(partKey)
          : Boolean(ctx.builtContainerTextAlign && sameValue('text-align', ctx.builtContainerTextAlign, extra.value, o));
        if (isInherited) continue;
      }
    }
    out.differences.push({
      kind: 'style', part: design.part, property: extra.property, expected: 'not set', actual: withToken(extra.value, extra.token),
      comment: `${capital(subject(design.part, extra.property))} is ${withToken(extra.value, extra.token)}; the design does not set it.`, priority: 'low'
    });
  }
}

const changeKey = (c: SpecChange) => `${c.part} ${c.property}`;
const changeText = (c: SpecChange) => withToken(c.to, c.token);

function compareState(want: SpecState, have: SpecState | undefined, parts: ReadonlySet<string>, o: CheckOptions, out: CheckResult): void {
  // Luci could not tell what the design does in this state: nothing to compare
  if (want.status === 'unknown') return;
  const haveChanges = have?.status === 'changes' ? have.changes : [];
  const unsure = !have || have.status === 'unknown'
    ? ` Luci found no ${want.state} change in the built one's stylesheets; if it changes through JavaScript, check it by hand.`
    : '';
  for (const c of want.changes) {
    const got = haveChanges.find(h => changeKey(h) === changeKey(c));
    if (got && sameValue(c.property, c.to, got.to, o)) { out.matches.push(`${want.state}: ${changeKey(c)}`); continue; }
    out.differences.push({
      kind: 'state', part: c.part, state: want.state, property: c.property, expected: changeText(c), actual: got ? changeText(got) : 'no change',
      comment: got
        ? `On ${want.state}, ${subject(c.part, c.property)} changes to ${changeText(got)}; the design says ${changeText(c)}.`
        : `On ${want.state}, ${subject(c.part, c.property)} does not change; the design changes it to ${changeText(c)}.${unsure}`,
      priority: 'medium'
    });
  }
  // Changes the design does not make, on parts both have
  for (const h of haveChanges) {
    if (!parts.has(h.part) || want.changes.some(c => changeKey(c) === changeKey(h))) continue;
    out.differences.push({
      kind: 'state', part: h.part, state: want.state, property: h.property, expected: 'no change', actual: changeText(h),
      comment: `On ${want.state}, ${subject(h.part, h.property)} changes to ${changeText(h)}; in the design it does not change.`, priority: 'low'
    });
  }
}

const motionKey = (m: SpecMotion) => `${m.part} ${m.kind} ${m.target}`;
const motionText = (m: SpecMotion) => `${m.duration} ${m.easing}${m.delay ? `, delay ${m.delay}` : ''}`;
const motionSubject = (m: SpecMotion) => subject(m.part, m.kind === 'transition' ? `transition of ${m.target}` : `animation ${m.target}`);
const motionOwner = (m: SpecMotion) => (m.part === 'container' ? 'it has' : `the ${m.part} has`);

function compareMotion(design: SpecMotion[], built: SpecMotion[], parts: ReadonlySet<string>, o: CheckOptions, out: CheckResult): void {
  for (const m of design) {
    if (!parts.has(m.part)) continue;
    // "all" covers any one property
    const got = built.find(b => motionKey(b) === motionKey(m)) ?? built.find(b => b.part === m.part && b.kind === 'transition' && b.target === 'all' && m.kind === 'transition');
    const property = `${m.kind} ${m.target}`;
    if (!got) {
      out.differences.push({
        kind: 'motion', part: m.part, property, expected: motionText(m), actual: 'none',
        comment: `${capital(motionOwner(m))} no ${m.kind === 'transition' ? `transition of ${m.target}` : `animation ${m.target}`}; the design has ${motionText(m)}.`, priority: 'medium'
      });
      continue;
    }
    const same = sameValue('duration', m.duration, got.duration, o) && sameValue('easing', m.easing, got.easing, o) && sameValue('delay', m.delay ?? '0s', got.delay ?? '0s', o);
    if (same) { out.matches.push(`${m.part} ${property}`); continue; }
    out.differences.push({
      kind: 'motion', part: m.part, property, expected: motionText(m), actual: motionText(got),
      comment: `${capital(motionSubject(m))} is ${motionText(got)}; the design has ${motionText(m)}.`, priority: 'medium'
    });
  }
  for (const b of built) {
    if (!parts.has(b.part) || design.some(m => motionKey(m) === motionKey(b)) || (b.target === 'all' && design.some(m => m.part === b.part && m.kind === 'transition'))) continue;
    out.differences.push({
      kind: 'motion', part: b.part, property: `${b.kind} ${b.target}`, expected: 'none', actual: motionText(b),
      comment: `${capital(motionSubject(b))} is ${motionText(b)}; the design has none.`, priority: 'low'
    });
  }
}

const RANK: Readonly<Record<SpecCheck['level'], number>> = { AAA: 3, AA: 2, yes: 2, fail: 1, no: 1, unknown: 0 };
const CHECK_NAMES: Readonly<Record<SpecCheck['check'], string>> = { contrast: 'text contrast', target: 'target size', focus: 'focus visible' };
const levelText = (c: SpecCheck) => `${c.measured} (${c.level === 'fail' ? 'fails AA' : c.level === 'yes' ? 'visible' : c.level === 'no' ? 'not visible' : c.level})`;

/** One accessibility check that got worse, as a sentence. */
function accessibilityComment(want: SpecCheck, got: SpecCheck): string {
  if (want.check === 'focus') return `Focus does not show: ${got.measured}. In the design it does (${want.measured}).`;
  const name = subject(want.part, CHECK_NAMES[want.check]);
  return `${capital(name)} is ${levelText(got)}; the design's is ${levelText(want)}.`;
}

function compareAccessibility(design: SpecCheck[], built: SpecCheck[], out: CheckResult, symmetric = false): void {
  for (const want of design) {
    const got = built.find(b => b.check === want.check && b.part === want.part);
    if (!got || !RANK[want.level] || !RANK[got.level]) continue;
    const name = CHECK_NAMES[want.check];
    if (symmetric ? (RANK[got.level] === RANK[want.level]) : (RANK[got.level] >= RANK[want.level])) { out.matches.push(`${want.part} ${name}`); continue; }
    out.differences.push({
      kind: 'accessibility', part: want.part, property: name, expected: levelText(want), actual: levelText(got),
      comment: accessibilityComment(want, got), priority: 'high'
    });
  }
}

const INLINE_TEXT_RANGE_EL = /^(?:em|i|strong|b|u|s|del|ins|mark|small|sub|sup|abbr|cite|q|time)(?:\s|\(|$)/i;
const VISIBLE_WRAPPER_STYLE_RE = /^(?:background|background-color|background-image|border|border-(?:top|right|bottom|left)(?:-(?:width|style|color))?|border-width|border-style|border-color|border-radius|border-(?:top|bottom)-(?:left|right)-radius|box-shadow|opacity)$/;

export type PartKind = 'container' | 'text' | 'icon' | 'image' | 'field' | 'action' | 'link' | 'item' | 'other';

const PLAIN_PART_KIND_LABELS: Readonly<Record<PartKind, string>> = {
  text: 'text',
  container: 'container',
  image: 'image',
  icon: 'icon',
  field: 'field',
  action: 'button',
  link: 'link',
  item: 'list item',
  other: 'other'
};

const PART_KIND_ORDER: readonly PartKind[] = ['container', 'text', 'image', 'icon', 'field', 'action', 'link', 'item', 'other'];

export interface PartLike {
  part: string;
  element: string;
  styles: readonly { property: string; value: string | { computed: string } }[];
}

export function classifyPartKind(p: Pick<PartLike, 'part' | 'element'>): PartKind {
  if (p.part === 'container') return 'container';
  const base = p.part.replace(/-\d+$/, '');
  const el = p.element.trim().toLowerCase();
  if (base === 'icon' || /^svg(?:\s|\(|$)/.test(el)) return 'icon';
  if (base === 'image' || /^(?:img|picture|image|video|canvas)(?:\s|\(|$)/.test(el)) return 'image';
  if (base === 'field' || /^(?:input|select|textarea)(?:\s|\(|$)/.test(el)) return 'field';
  if (base === 'action' || /^button(?:\s|\(|$)/.test(el)) return 'action';
  if (base === 'link' || /^a(?:\s|\(|$)/.test(el)) return 'link';
  if (base === 'item' || /^li(?:\s|\(|$)/.test(el)) return 'item';
  if (
    el === 'text'
    || /\(text\)/.test(el)
    || /^(?:span|p|h[1-6]|label|code|pre|kbd|blockquote|figcaption|dt|dd)(?:\s|\(|$)/.test(el)
    || ['heading', 'description', 'label', 'code'].includes(base)
  ) {
    return 'text';
  }
  if (
    /^(?:div|section|article|main|aside|header|footer|nav|ul|ol|figure|dialog)(?:\s|\(|$)/.test(el)
    || /\((?:flex|box|frame|group|component|instance|section)\)/.test(el)
  ) {
    return 'container';
  }
  return 'other';
}

function isUnstyledWrapperDiv(p: PartLike): boolean {
  if (p.part === 'container') return false;
  if (classifyPartKind(p) !== 'container') return false;
  if (!/^div(?:\s|\(|$)/i.test(p.element.trim())) return false;
  for (const s of p.styles) {
    if (!VISIBLE_WRAPPER_STYLE_RE.test(s.property)) continue;
    const val = typeof s.value === 'string' ? s.value : s.value.computed;
    if (!isNothingStyleValue(s.property, val)) return false;
  }
  return true;
}

export interface PartPairingResult<D extends PartLike, B extends PartLike> {
  pairs: { want: D; have: B }[];
  unmatchedDesign: D[];
  unmatchedBuilt: B[];
}

/**
 * Pair Figma design parts with target parts: exact part-name matches first, then in order
 * within each part kind (`container`, `text`, `icon`, ...). Unmatched non-root wrapper `div`s
 * without visible styles are skipped cleanly.
 */
export function pairPartsByPositionAndKind<D extends PartLike, B extends PartLike>(
  designParts: readonly D[],
  builtParts: readonly B[]
): PartPairingResult<D, B> {
  const usedD = new Set<number>();
  const usedB = new Set<number>();
  const pairs: { want: D; have: B }[] = [];

  // 1. Exact part-name agreement wins first
  designParts.forEach((want, di) => {
    const bi = builtParts.findIndex((have, idx) => !usedB.has(idx) && have.part === want.part);
    if (bi !== -1) {
      usedD.add(di);
      usedB.add(bi);
      pairs.push({ want, have: builtParts[bi]! });
    }
  });

  // 2. Remaining parts paired in order within each kind (excluding inline text-formatting spans)
  const remD = designParts
    .map((p, idx) => ({ p, idx }))
    .filter(x => !usedD.has(x.idx) && !INLINE_TEXT_RANGE_EL.test(x.p.element));
  const remB = builtParts
    .map((p, idx) => ({ p, idx }))
    .filter(x => !usedB.has(x.idx) && !INLINE_TEXT_RANGE_EL.test(x.p.element));

  const builtQueues = new Map<PartKind, { p: B; idx: number }[]>();
  for (const b of remB) {
    const kind = classifyPartKind(b.p);
    const list = builtQueues.get(kind) ?? [];
    list.push(b);
    builtQueues.set(kind, list);
  }

  for (const d of remD) {
    const kind = classifyPartKind(d.p);
    const q = builtQueues.get(kind);
    if (q && q.length > 0) {
      const b = q.shift()!;
      usedD.add(d.idx);
      usedB.add(b.idx);
      pairs.push({ want: d.p, have: b.p });
    }
  }

  const unmatchedDesign = remD
    .filter(d => !usedD.has(d.idx) && !isUnstyledWrapperDiv(d.p))
    .map(d => d.p);
  const unmatchedBuilt = remB
    .filter(b => !usedB.has(b.idx) && !isUnstyledWrapperDiv(b.p))
    .map(b => b.p);

  return { pairs, unmatchedDesign, unmatchedBuilt };
}

function applyVariantToSpec(design: ComponentSpec, variant: SpecVariant): ComponentSpec {
  if (variant.styles.length === 0) return design;
  const parts = design.parts.map(p => ({ ...p, styles: p.styles.map(s => ({ ...s })) }));
  for (const override of variant.styles) {
    const target = parts.find(p => p.part === override.part);
    if (!target) continue;
    const idx = target.styles.findIndex(s => s.property === override.property);
    const nextStyle: SpecStyle = {
      property: override.property,
      value: override.value,
      ...(override.token ? { token: override.token } : {})
    };
    if (idx >= 0) target.styles[idx] = nextStyle;
    else target.styles.push(nextStyle);
  }
  return { ...design, parts };
}

function normFigmaNodeId(id: string): string {
  const m = /^I([^;]+);(.*)$/.exec(id.trim());
  const clean = m ? m[1]! : id.trim();
  return clean.replace(/-/g, ':');
}

function variantMatchesLayer(variant: SpecVariant, layer: { fileKey?: string; nodeId: string }): boolean {
  if (!variant.nodeId) return false;
  if (layer.fileKey && variant.fileKey && variant.fileKey !== layer.fileKey) return false;
  return normFigmaNodeId(variant.nodeId) === normFigmaNodeId(layer.nodeId)
    || variant.nodeId.replace(/-/g, ':') === layer.nodeId.replace(/-/g, ':');
}

function sharedTextPartsAlign(design: ComponentSpec, options: CheckOptions): string | undefined {
  const container = design.parts.find(p => p.part === 'container');
  if (container?.styles.some(s => s.property === 'text-align')) return undefined;
  const textParts = design.parts.filter(p => p.part !== 'container' && classifyPartKind(p) === 'text');
  if (textParts.length === 0) return undefined;
  const aligns = textParts.map(p => p.styles.find(s => s.property === 'text-align')?.value);
  if (aligns.some(a => !a)) return undefined;
  const first = aligns[0]!;
  return aligns.every(a => sameValue('text-align', first, a!, options)) ? first : undefined;
}

function checkComponentSingle(design: ComponentSpec, built: ComponentSpec, options: CheckOptions = {}): CheckResult {
  const out: CheckResult = { design: { name: design.meta.name, type: design.meta.type, source: design.meta.source }, matches: [], differences: [] };
  const isFigma = design.meta.origin === 'figma';
  const both = new Set<string>();
  const stripFigmaSizes = (part: SpecPart): SpecPart =>
    isFigma ? { ...part, styles: part.styles.filter(s => s.property !== 'width' && s.property !== 'height') } : part;
  const inferredContainerTextAlign = sharedTextPartsAlign(design, options);
  const inheritedTextAlign = options.inheritedTextAlignParts
    ? (options.inheritedTextAlignParts instanceof Set
        ? options.inheritedTextAlignParts
        : new Set(options.inheritedTextAlignParts))
    : undefined;
  const builtContainerTextAlign = built.parts.find(p => p.part === 'container')?.styles.find(s => s.property === 'text-align')?.value;

  if (isFigma) {
    const { pairs, unmatchedDesign, unmatchedBuilt } = pairPartsByPositionAndKind(design.parts, built.parts);
    if (unmatchedDesign.length > 0 || unmatchedBuilt.length > 0) {
      const countByKind = (paired: readonly PartLike[], unmatched: readonly PartLike[]) => {
        const counts = new Map<PartKind, number>();
        for (const p of [...paired, ...unmatched]) {
          const k = classifyPartKind(p);
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        return counts;
      };
      const designCounts = countByKind(pairs.map(x => x.want), unmatchedDesign);
      const builtCounts = countByKind(pairs.map(x => x.have), unmatchedBuilt);
      const differingKinds = PART_KIND_ORDER.filter(k => (designCounts.get(k) ?? 0) !== (builtCounts.get(k) ?? 0));
      const partCountText = (n: number, label?: string) =>
        `${n}${label ? ` ${label}` : ''} ${n === 1 ? 'part' : 'parts'}`;
      const sentences = differingKinds.map(k =>
        `Structure differs: the design has ${partCountText(designCounts.get(k) ?? 0, PLAIN_PART_KIND_LABELS[k])}, the page has ${builtCounts.get(k) ?? 0}.`
      );
      const formatCountList = (counts: ReadonlyMap<PartKind, number>) =>
        differingKinds.map(k => partCountText(counts.get(k) ?? 0, PLAIN_PART_KIND_LABELS[k])).join(', ');
      out.differences.push({
        kind: 'part',
        part: 'container',
        property: 'structure',
        expected: formatCountList(designCounts) || '0 parts',
        actual: formatCountList(builtCounts) || '0 parts',
        comment: sentences.join(' ') || `Structure differs: the design has ${partCountText(pairs.length + unmatchedDesign.length)}, the page has ${pairs.length + unmatchedBuilt.length}.`,
        priority: 'medium'
      });
    }
    for (const { want, have } of pairs) {
      both.add(want.part);
      compareStyles(
        stripFigmaSizes(want),
        stripFigmaSizes({ ...have, part: want.part }),
        options,
        out,
        {
          inferredContainerTextAlign,
          builtPartName: have.part,
          inheritedTextAlign,
          builtContainerTextAlign
        }
      );
    }
  } else {
    const builtParts = new Map(built.parts.map(p => [p.part, p]));
    for (const want of design.parts) {
      const have = builtParts.get(want.part);
      if (!have) {
        if (INLINE_TEXT_RANGE_EL.test(want.element)) continue;
        out.differences.push({
          kind: 'part', part: want.part, property: 'part', expected: want.element, actual: 'none',
          comment: `The design has ${article(want.part)} ${want.part} (${want.element})${want.optional ? ', optional' : ''}; the built one has none.`, priority: want.optional ? 'low' : 'medium'
        });
        continue;
      }
      both.add(want.part);
      compareStyles(want, have, options, out, {
        inferredContainerTextAlign,
        builtPartName: have.part,
        inheritedTextAlign,
        builtContainerTextAlign
      });
    }
    for (const extra of built.parts.filter(p => !design.parts.some(d => d.part === p.part))) {
      if (INLINE_TEXT_RANGE_EL.test(extra.element)) continue;
      out.differences.push({
        kind: 'part', part: extra.part, property: 'part', expected: 'none', actual: extra.element,
        comment: `The built one has ${article(extra.part)} ${extra.part} (${extra.element}) that the design does not have.`, priority: 'low'
      });
    }
  }
  for (const want of design.states) compareState(want, built.states.find(s => s.state === want.state), both, options, out);
  compareMotion(design.motion, built.motion, both, options, out);
  compareAccessibility(design.accessibility, built.accessibility, out, options.symmetricAccessibility);
  return out;
}

export function summarizeVariantDifferences(
  items: readonly { part?: string; property: string; value: string; token?: string }[]
): string {
  if (items.length === 0) return 'the base design';
  const formatted: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const propName = item.part ? item.property : (item.property.split(/\s+/).pop() ?? item.property);
    if (!item.token && isNothingStyleValue(propName, item.value)) continue;
    const cleanPart = item.part && item.part !== 'container' ? `${item.part} ` : '';
    const piece = item.token
      ? item.token.replace(/^--/, '').replace(/^color-/, '')
      : `${cleanPart}${item.property} ${item.value}`;
    if (!seen.has(piece)) {
      seen.add(piece);
      formatted.push(piece);
    }
  }
  if (formatted.length === 0) return 'the base design';
  if (formatted.length <= 3) return formatted.join(', ');
  return `${formatted.slice(0, 3).join(', ')}, +${formatted.length - 3} more`;
}

export function formatVariantCheckLabel(v: SpecVariant): string {
  const trimmed = v.name.trim();
  const isPlaceholder = /^variant-\d+$/i.test(trimmed) || /^base$/i.test(trimmed);
  if (v.styles.length === 0 && (isPlaceholder || /^the base design$/i.test(trimmed))) {
    return 'the base design';
  }
  if (isPlaceholder) {
    return summarizeVariantDifferences(v.styles);
  }
  return trimmed;
}

/** Compare a built component (its file, read) with its design file (read). */
export function checkComponent(design: ComponentSpec, built: ComponentSpec, options: CheckOptions = {}): CheckResult {
  const isFigma = design.meta.origin === 'figma';
  const variants = isFigma ? design.variants : undefined;
  if (!variants || variants.length === 0) {
    return checkComponentSingle(design, built, options);
  }

  if (options.variantLayer) {
    const bound = variants.find(v => variantMatchesLayer(v, options.variantLayer!));
    if (bound) {
      return {
        ...checkComponentSingle(applyVariantToSpec(design, bound), built, options),
        variant: formatVariantCheckLabel(bound)
      };
    }
  }

  const baseIdx = Math.max(0, variants.findIndex(v => v.styles.length === 0));
  let bestIdx = baseIdx;
  let bestRes = checkComponentSingle(applyVariantToSpec(design, variants[baseIdx]!), built, options);

  for (let i = 0; i < variants.length; i++) {
    if (i === baseIdx) continue;
    const res = checkComponentSingle(applyVariantToSpec(design, variants[i]!), built, options);
    // Strict fewer differences wins; on a tie, the base row wins (closest match, never hide real differences)
    if (res.differences.length < bestRes.differences.length) {
      bestIdx = i;
      bestRes = res;
    }
  }

  return {
    ...bestRes,
    variant: formatVariantCheckLabel(variants[bestIdx]!)
  };
}

/**
 * One run of the design check (v0.4, automatic design check), as the dev toolbar sends it to the
 * project each time it checks (again): the design, the built component and page, when, how many
 * values match and every difference. The project keeps the latest run of each check for the agent.
 */
export const checkRunSchema = z.object({
  /** The design file (".luci/design/<file>", a basket export's name, or a pasted file's name). */
  design: z.string().min(1).max(300),
  /** How the toolbar names the design ("primary-button (button) from example.com"). */
  label: z.string().max(300),
  selector: z.string().min(1).max(1000),
  /** The page (origin and path). */
  page: z.url().max(2000),
  checkedAt: z.iso.datetime(),
  matches: z.number().int().nonnegative(),
  differences: z.array(z.object({
    kind: z.enum(CHECK_KINDS),
    part: z.string().max(200),
    state: z.string().max(40).optional(),
    property: z.string().max(200),
    expected: z.string().max(1000),
    actual: z.string().max(1000),
    comment: z.string().max(2000),
    priority: z.enum(['high', 'medium', 'low'])
  })).max(500)
});
export type CheckRun = z.infer<typeof checkRunSchema>;

/** A check run as text for the agent: what was checked, when, and each difference to fix. */
export function formatCheckRun(run: CheckRun): string {
  return formatCheckRunWithNotes(run, []);
}

/** A check run correlated with open feedback notes for the agent or CLI. */
export function formatCheckRunWithNotes(
  run: CheckRun,
  notes: readonly { ref: string; check?: { design: string; part: string; property: string; state?: string } }[] = []
): string {
  const d = run.differences;
  const normalize = (f: string) => f.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
  const runDesign = normalize(run.design);
  const findNote = (part: string, prop: string, state?: string) =>
    notes.find(n => n.check && normalize(n.check.design) === runDesign && n.check.part === part && n.check.property === prop && (n.check.state ?? '') === (state ?? ''));

  return [
    `## ${oneLine(run.label || run.design)}: ${d.length ? `${d.length} difference${d.length === 1 ? '' : 's'}` : 'matches design'}`,
    `- Design: ${oneLine(run.design)}; built: \`${oneLine(run.selector)}\` on ${oneLine(run.page)}`,
    `- Checked ${run.checkedAt}; ${run.matches} value${run.matches === 1 ? '' : 's'} match.`,
    ...(d.length ? ['', ...d.map((x, i) => {
      const n = findNote(x.part, x.property, x.state);
      const noteRef = n ? ` [Note: ${n.ref}]` : '';
      return `${i + 1}. ${oneLine(x.comment)}${x.priority === 'high' ? ' (accessibility)' : ''}${noteRef}`;
    })] : [])
  ].join('\n');
}

/**
 * The check as text to copy (the extension has no feedback notes): what was compared, and each
 * difference as a numbered fix for the agent.
 */
export function formatCheckReport(result: CheckResult, built: { selector: string; page: string; designFile?: string }): string {
  const d = result.differences;
  const out = [
    `# Design check: ${oneLine(result.design.name)} (${oneLine(result.design.type)})`,
    `Built: \`${oneLine(built.selector)}\` on ${oneLine(built.page)}`,
    `Design: ${oneLine(built.designFile ?? result.design.name)}, captured from ${oneLine(result.design.source)}`,
    `${result.matches.length} value${result.matches.length === 1 ? '' : 's'} match; ${d.length} difference${d.length === 1 ? '' : 's'}.`,
    UI_DATA_LINE
  ];
  if (d.length) {
    out.push('', 'Make the built component match the design:');
    d.forEach((x, i) => out.push(`${i + 1}. ${oneLine(x.comment)}${x.priority === 'high' ? ' (accessibility)' : ''}`));
  } else {
    out.push('', 'Nothing to fix: it matches the design.');
  }
  return `${out.join('\n')}\n`;
}
