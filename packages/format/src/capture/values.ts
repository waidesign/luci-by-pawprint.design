/** Writing captured values with the user's unit and color settings. Pure and browser-safe. */
import { formatHex, formatHex8, formatHsl, formatRgb, oklch, parse, type Color } from 'culori';
import { captureSettingsSchema, type CaptureSettings } from './schema.js';

export type ResolvedSettings = { units: 'smart' | 'px' | 'rem' | 'both'; colors: 'hex' | 'rgb' | 'hsl' | 'oklch'; rootFontSize: number };

export const resolveSettings = (settings: CaptureSettings = {}): ResolvedSettings => captureSettingsSchema.parse(settings);

/** Round to at most `digits` decimals and drop trailing zeros: 1.50 -> "1.5", 2.000 -> "2". */
export const round = (n: number, digits = 3): string => {
  const s = n.toFixed(digits).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
};

const PX = /(-?\d*\.?\d+)px\b/g;
const HAS_PX = /\d+px\b/;
/** Properties that scale with the user's root font size in Smart mode (text + spacing). */
const SMART_REM_PROPS = /^(font-size|line-height|padding|margin|gap|row-gap|column-gap)/;
/** Authored fluid/layout lengths preserved verbatim in Smart mode (%, vw, vh, dvw, dvh, auto, fit-content). */
const FLUID_LENGTH = /^(\d*\.?\d+%|auto|fit-content|min-content|max-content|stretch|-webkit-fill-available|\d*\.?\d+(vw|vh|dvw|dvh|svw|svh|lvw|lvh))$/i;

/**
 * A length as the settings ask: "16px", "1rem", "16px (1rem)", or "smart" (rem for text and
 * spacing, authored %/vw/vh preserved for fluid layouts, px for borders, radii, shadows and
 * letter-spacing). Only px values are converted; keywords (normal, auto) and other units are left
 * as they are. Works on lists ("12px 20px").
 */
export function formatLength(computed: string, settings: CaptureSettings = {}, property?: string, authored?: string): string {
  const s = resolveSettings(settings);
  const px = computed.replace(PX, (_m, n: string) => `${round(Number(n))}px`);
  if (s.units === 'smart') {
    if (authored && FLUID_LENGTH.test(authored.trim())) return authored.trim();
    if (!HAS_PX.test(computed)) return px;
    if (!property || SMART_REM_PROPS.test(property)) {
      return computed.replace(PX, (_m, n: string) => (Number(n) === 0 ? '0' : `${round(Number(n) / s.rootFontSize, 4)}rem`));
    }
    return px;
  }
  if (s.units === 'px' || !HAS_PX.test(computed)) return px;
  const rem = computed.replace(PX, (_m, n: string) => (Number(n) === 0 ? '0' : `${round(Number(n) / s.rootFontSize, 4)}rem`));
  return s.units === 'rem' ? rem : `${px} (${rem})`;
}

const num = (n: number, digits: number) => round(Math.abs(n) < 1e-9 ? 0 : n, digits);

/**
 * A computed transform as people write it: the browser reports "matrix(1, 0, 0, 1, 0, -12)", this
 * gives "translateY(-12px)". 2D matrices (and 3D ones that are really 2D) become translate, rotate
 * and scale; anything with skew, a mirror or depth is returned unchanged.
 */
export function formatTransform(computed: string): string {
  const text = computed.trim();
  const m = /^matrix(3d)?\(([^)]*)\)$/.exec(text);
  if (!m) return text;
  const v = m[2]!.split(',').map(Number);
  if (v.some(Number.isNaN)) return text;
  let a: number, b: number, c: number, d: number, e: number, f: number;
  if (m[1]) {
    if (v.length !== 16) return text;
    const flat = [2, 3, 6, 7, 8, 9, 11, 14].every(i => Math.abs(v[i]!) < 1e-9) && v[10] === 1 && v[15] === 1;
    if (!flat) return text;
    [a, b, c, d, e, f] = [v[0]!, v[1]!, v[4]!, v[5]!, v[12]!, v[13]!];
  } else {
    if (v.length !== 6) return text;
    [a, b, c, d, e, f] = v as [number, number, number, number, number, number];
  }
  // translate(e, f) rotate(θ) scale(sx, sy) is [sx·cos, sx·sin, -sy·sin, sy·cos, e, f]
  const sx = Math.hypot(a, b);
  if (sx < 1e-9 || a * d - b * c <= 0) return text;
  const ax = a / sx;
  const bx = b / sx;
  const skew = ax * c + bx * d;
  const sy = Math.hypot(c - ax * skew, d - bx * skew);
  if (Math.abs(skew / sy) > 1e-3) return text;
  const angle = (Math.atan2(b, a) * 180) / Math.PI;
  const parts: string[] = [];
  const x = num(e, 2);
  const y = num(f, 2);
  if (x !== '0' && y !== '0') parts.push(`translate(${x}px, ${y}px)`);
  else if (y !== '0') parts.push(`translateY(${y}px)`);
  else if (x !== '0') parts.push(`translateX(${x}px)`);
  if (num(angle, 2) !== '0') parts.push(`rotate(${num(angle, 2)}deg)`);
  const [sxs, sys] = [num(sx, 3), num(sy, 3)];
  if (sxs !== '1' || sys !== '1') parts.push(sxs === sys ? `scale(${sxs})` : `scale(${sxs}, ${sys})`);
  return parts.length ? parts.join(' ') : 'none';
}

/** The layers of a list value ("a, b(c, d), e" -> ["a", "b(c, d)", "e"]). */
const layers = (text: string) => text.split(/,(?![^(]*\))/).map(l => l.trim()).filter(Boolean);
const LAYER_COLOR = /rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b|\btransparent\b/i;

/**
 * A box-shadow without the layers nobody sees: Tailwind writes "transparent 0px 0px 0px 0px" rings
 * before every real shadow. A shadow of only such layers is "none".
 */
export function formatShadow(computed: string): string {
  const text = computed.trim();
  if (text === 'none') return text;
  const all = layers(text);
  const seen = all.filter(l => {
    const color = LAYER_COLOR.exec(l)?.[0];
    return !(color && isTransparent(color));
  });
  return seen.length === all.length ? text : seen.length ? seen.join(', ') : 'none';
}

const URL_VALUE = /url\((?:[^()"']|"[^"]*"|'[^']*')*\)/gi;
/**
 * A value with every url(...) replaced by "<image>": files never carry an image's address (FR21).
 * "linear-gradient(...), url("https://cdn/x.jpg")" -> "linear-gradient(...), <image>".
 */
export const withoutUrls = (value: string): string => value.replace(URL_VALUE, '<image>');

/**
 * Tailwind's internal variables (--tw-bg-opacity, --tw-ring-shadow, --tw-shadow...): plumbing the
 * framework writes into every rule, never a design token a person chose (B-04).
 */
export const isFrameworkPlumbing = (token: string) => /^--tw-/.test(token);

/**
 * True when an authored value only routes through framework plumbing ("rgb(224 193 43 /
 * var(--tw-bg-opacity, 1))", "var(--tw-ring-offset-shadow), var(--tw-shadow)"): it says no more than
 * the computed value, so it is left out (B-04).
 */
export function plumbingOnly(authored: string): boolean {
  const refs = [...authored.matchAll(/var\(\s*(--[\w-]+)/g)].map(m => m[1]!);
  return refs.length > 0 && refs.every(isFrameworkPlumbing);
}

/**
 * The custom property a color function wraps: "hsl(var(--foreground))", "rgb(var(--x) / 0.5)" ->
 * { fn: "hsl", token: "--foreground" } (shadcn and similar keep bare channels in the variable). Null
 * for anything else, and for framework plumbing (B-02).
 */
export function colorFunctionToken(value: string): { fn: string; token: string } | null {
  const m = /^(hsla?|rgba?|oklch|oklab|lab|lch|hwb)\(\s*var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)/i.exec(value.trim());
  if (!m || isFrameworkPlumbing(m[2]!)) return null;
  return { fn: m[1]!.toLowerCase().replace(/^(hsl|rgb)a$/, '$1'), token: m[2]! };
}

/**
 * Bare color channels in a custom property ("20 14.3% 4.1%") as a color: through the function the
 * page wraps them in, else as HSL when they read as hue, saturation %, lightness % (the shadcn
 * convention). Null when the value is already a color, or is not channels (B-02).
 */
export function channelColor(value: string, fn?: string): string | null {
  const v = value.trim();
  if (!/^-?[\d.]/.test(v) || !/^[-\d.%\s/]+(deg)?[-\d.%\s/]*$/i.test(v)) return null;
  const name = fn ?? (/^-?[\d.]+(deg)?\s+[\d.]+%\s+[\d.]+%(\s*\/\s*[\d.]+%?)?$/i.test(v) ? 'hsl' : undefined);
  if (!name) return null;
  const color = `${name}(${v})`;
  return parseColor(color) ? color : null;
}

/** A px number from a computed length ("16px" -> 16), or null. */
export function pxValue(computed: string): number | null {
  const m = /^(-?\d*\.?\d+)px$/.exec(computed.trim());
  return m ? Number(m[1]) : null;
}

/**
 * A color, or undefined when the text is not one. culori's parse can throw instead of returning
 * undefined on some non-color values (lattice.com's "drop-shadow(0 0px 1px rgb(0 31 31 / 24%)) ..."
 * custom properties), so every color read goes through here.
 */
export function parseColor(text: string): Color | undefined {
  const trimmed = text.trim();
  // Reject bare hex-like numbers/words without '#' (e.g. font-weight "400" / "700" parsed as #400 / #700 by culori)
  if (!trimmed || /^[0-9a-f]+$/i.test(trimmed)) return undefined;
  try {
    return parse(trimmed);
  } catch {
    return undefined;
  }
}

/** True for a fully transparent color. */
export function isTransparent(computed: string): boolean {
  const c = parseColor(computed);
  return computed.trim() === 'transparent' || (c !== undefined && (c.alpha ?? 1) === 0);
}

/** A color as the settings ask. Unknown values (currentcolor, gradients) are returned unchanged. */
export function formatColor(computed: string, settings: CaptureSettings = {}): string {
  const s = resolveSettings(settings);
  const c = parseColor(computed);
  if (!c) return computed.trim();
  if ((c.alpha ?? 1) === 0) return 'transparent';
  switch (s.colors) {
    case 'hex':
      return (c.alpha ?? 1) < 1 ? formatHex8(c) : formatHex(c);
    case 'rgb':
      return formatRgb(c);
    case 'hsl':
      return formatHsl(c);
    case 'oklch': {
      const o = oklch(c);
      const alpha = (o.alpha ?? 1) < 1 ? ` / ${round(o.alpha ?? 1, 3)}` : '';
      return `oklch(${round(o.l * 100, 2)}% ${round(o.c, 4)} ${round(o.h ?? 0, 2)}${alpha})`;
    }
  }
}

/** One key per color, the same for "rgb(15, 98, 254)" and "#0f62fe": for grouping and matching. */
export function colorKey(computed: string): string | null {
  const c = parseColor(computed);
  if (!c) return null;
  return (c.alpha ?? 1) < 1 ? formatHex8(c) : formatHex(c);
}

/**
 * CSS initial / "nothing set" values shared between capture filtering (`component.ts`)
 * and style comparison (`check.ts`).
 * `align-items: normal` stays distinct from `flex-start`.
 */
export const CSS_DEFAULT_NOTHING: Readonly<Record<string, RegExp>> = {
  gap: /^(normal|0px|0)$/,
  'row-gap': /^(normal|0px|0)$/,
  'column-gap': /^(normal|0px|0)$/,
  border: /^none$/,
  'border-radius': /^0px$/,
  'box-shadow': /^none$/,
  'background-image': /^none$/,
  opacity: /^1$/,
  cursor: /^auto$/,
  'outline-offset': /^0px$/,
  'text-align': /^(start|left)$/,
  'letter-spacing': /^(normal|0px|0)$/,
  'text-transform': /^none$/,
  'text-decoration': /^none$/,
  'text-decoration-line': /^none$/,
  'flex-direction': /^row$/,
  'align-items': /^normal$/,
  'justify-content': /^(normal|flex-start|flow-start|start)$/,
  transform: /^none$/,
  'grid-template-columns': /^none$/,
  'flex-wrap': /^nowrap$/,
  'max-width': /^none$/
};

const FLOW_ALIGNMENT_PROPERTIES: ReadonlySet<string> = new Set([
  'align-items',
  'align-self',
  'align-content',
  'justify-content',
  'justify-items',
  'justify-self'
]);

/** Convert CSSWG flow-start/flow-end computed alignment keywords back to flex-start/flex-end, preserving safe/unsafe. */
export function normalizeFlowAlignment(property: string, value: string): string {
  if (!FLOW_ALIGNMENT_PROPERTIES.has(property)) return value;
  return value.replace(/\bflow-(start|end)\b/gi, (_, side: string) => `flex-${side.toLowerCase()}`);
}

export const isFlowAlignmentProperty = (property: string): boolean => FLOW_ALIGNMENT_PROPERTIES.has(property);

/** True when a property's value equals its CSS initial / "nothing set" value. */
export function isNothingStyleValue(property: string, value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return true;
  if (property === 'background-color' || property === 'placeholder-color') return isTransparent(trimmed);
  return CSS_DEFAULT_NOTHING[property]?.test(trimmed) ?? false;
}
