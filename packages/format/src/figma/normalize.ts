/**
 * Normalizes validated Figma import payloads into standard `@luci-dev/format/capture` structures
 * (`ComponentCapture`, `SectionCapture`, `TypographySystem`, `ColorSystem`, `SpacingSystem`).
 * Pure and browser-safe.
 */
import {
  type CaptureMeta,
  type ColorRole,
  type ColorSystem,
  type ComponentCapture,
  type SectionCapture,
  type SpacingSystem,
  type TextStyle,
  type TypographySystem
} from '../capture/schema.js';
import { toCaptureName } from '../capture/format.js';
import { pairPartsByPositionAndKind, summarizeVariantDifferences } from '../capture/check.js';
import { formatColor, isNothingStyleValue, round } from '../capture/values.js';
import {
  computeStructureSignature,
  figmaNodeUrl,
  layerIdentityKey,
  normalizeFrameNodeId,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  type FigmaImportPayload,
  type FigmaLayersFile,
  type FigmaNode,
  type FigmaPaint,
  type FigmaRgba,
  type FigmaTokensFile,
  type FigmaVariable
} from './schema.js';

export interface FigmaNormalizeOptions {
  /** ISO date YYYY-MM-DD (defaults to today). */
  date?: string;
  /** Optional confirmed layer mappings from `.luci/figma/layers.json`. */
  layersFile?: FigmaLayersFile;
  /** Optional confirmed token mappings from `.luci/figma/tokens.json`. */
  tokensFile?: FigmaTokensFile;
  /** Optional confirmed component groups (`groupSlug -> nodes[]`). */
  groups?: ReadonlyMap<string, readonly FigmaNode[]>;
  /** Explicit section rule filename to use for this frame (avoids cross-frame collisions). */
  sectionFileName?: string;
  /** Existing filenames already taken by other imports (avoids cross-import collisions). */
  takenFileNames?: ReadonlySet<string>;
}

export interface NormalizedFigmaOutput {
  components: { fileName: string; layerKey: string; capture: ComponentCapture }[];
  section: { fileName: string; capture: SectionCapture } | null;
  typography: { fileName: string; capture: TypographySystem } | null;
  color: { fileName: string; capture: ColorSystem } | null;
  spacing: { fileName: string; capture: SpacingSystem } | null;
}

const FIGMA_DESIGN_SOURCE_BASE = 'https://www.figma.com/design';

export function figmaCaptureSource(fileKey: string): string {
  return `${FIGMA_DESIGN_SOURCE_BASE}/${fileKey}`;
}

export function figmaCaptureFileName(scope: 'component' | 'section' | 'system', name: string): string {
  return `figma-com.${scope}.${name}.design.md`;
}

export function figmaColorToCss(c: FigmaRgba, paintOpacity?: number): string {
  const a = (c.a ?? 1) * (paintOpacity ?? 1);
  const r = Math.round(c.r * 255);
  const g = Math.round(c.g * 255);
  const b = Math.round(c.b * 255);
  const raw = a < 0.999 ? `rgba(${r}, ${g}, ${b}, ${round(a, 3)})` : `rgb(${r}, ${g}, ${b})`;
  return formatColor(raw, { colors: 'hex' });
}

function visibleSolid(paints: readonly FigmaPaint[] | undefined): FigmaPaint | undefined {
  return paints?.find(p => p.visible !== false && p.type === 'SOLID' && p.color);
}

const PRIMARY_ALIGN_MAP: Readonly<Record<string, string>> = {
  MIN: 'flex-start',
  CENTER: 'center',
  MAX: 'flex-end',
  SPACE_BETWEEN: 'space-between'
};

const COUNTER_ALIGN_MAP: Readonly<Record<string, string>> = {
  MIN: 'flex-start',
  CENTER: 'center',
  MAX: 'flex-end',
  BASELINE: 'baseline'
};

const WEIGHT_WORD_MAP: Readonly<Record<string, number>> = {
  thin: 100,
  hairline: 100,
  extralight: 200,
  'extra light': 200,
  ultralight: 200,
  light: 300,
  regular: 400,
  normal: 400,
  medium: 500,
  semibold: 600,
  'semi bold': 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  'extra bold': 800,
  ultrabold: 800,
  black: 900,
  heavy: 900
};

export function resolveFigmaWeightNumber(weight?: number, style?: string): number | undefined {
  if (typeof weight === 'number' && Number.isFinite(weight)) return Math.round(weight);
  if (!style) return undefined;
  const normalized = style.toLowerCase().replace(/italic/g, '').trim();
  return WEIGHT_WORD_MAP[normalized];
}

function resolveBoundToken(
  payload: FigmaImportPayload,
  node: FigmaNode,
  fields: readonly string[],
  tokensFile?: FigmaTokensFile
): string | undefined {
  if (!tokensFile || !node.bound) return undefined;
  for (const field of fields) {
    const ids = node.bound[field];
    if (!ids?.length) continue;
    for (const id of ids) {
      const v = payload.variables.find(x => x.id === id);
      if (!v) continue;
      const entry = tokensFile.tokens[tokenIdentityKey(payload.figma.fileKey, v)];
      if (entry?.status === 'mapped' && entry.code?.token) {
        return entry.code.token;
      }
    }
  }
  return undefined;
}

/** Resolve the leaf value of a Figma variable through up to 16 aliases. */
export function resolveVariableChain(
  variables: readonly FigmaVariable[],
  id: string
): { resolved: FigmaVariable; aliasOf: FigmaVariable | null } | null {
  const byId = new Map(variables.map(v => [v.id, v]));
  const start = byId.get(id);
  if (!start) return null;
  let curr = start;
  let immediateAlias: FigmaVariable | null = null;
  const seen = new Set<string>([curr.id]);
  while (typeof curr.value === 'object' && curr.value !== null && 'aliasOf' in curr.value) {
    const next = byId.get(curr.value.aliasOf);
    if (!next || seen.has(next.id)) break;
    if (!immediateAlias) immediateAlias = next;
    seen.add(next.id);
    curr = next;
  }
  return { resolved: curr, aliasOf: immediateAlias };
}

export function formatVariableValue(v: FigmaVariable, all: readonly FigmaVariable[]): string {
  const chain = resolveVariableChain(all, v.id);
  const val = chain ? chain.resolved.value : v.value;
  if (typeof val === 'object' && val !== null && 'r' in val) {
    return figmaColorToCss(val);
  }
  if (typeof val === 'number') {
    return v.type === 'FLOAT' && !/weight|opacity|ratio/i.test(v.name) ? `${round(val)}px` : round(val);
  }
  return typeof val === 'string' ? val : String(val);
}

function nodeElementLabel(node: FigmaNode): string {
  switch (node.type) {
    case 'TEXT':
      return 'span (text)';
    case 'FRAME':
    case 'COMPONENT':
    case 'INSTANCE':
    case 'SECTION':
      return node.layout && node.layout.mode !== 'NONE' ? 'div (flex)' : 'div (box)';
    default:
      return `div (${node.type.toLowerCase()})`;
  }
}

function formatBoxPadding(pad: readonly [number, number, number, number]): string {
  const [t, r, b, l] = pad.map(v => `${round(v)}px`);
  if (t === r && r === b && b === l) return t!;
  if (t === b && r === l) return `${t} ${r}`;
  return `${t} ${r} ${b} ${l}`;
}

function formatBoxRadius(radius: readonly [number, number, number, number]): string {
  const [tl, tr, br, bl] = radius.map(v => `${round(v)}px`);
  if (tl === tr && tr === br && br === bl) return tl!;
  return `${tl} ${tr} ${br} ${bl}`;
}

function nodeStyles(
  node: FigmaNode,
  payload: FigmaImportPayload,
  tokensFile?: FigmaTokensFile
): { property: string; value: { computed: string; token?: string } }[] {
  const styles: { property: string; value: { computed: string; token?: string } }[] = [];
  const push = (property: string, computed: string, tokenFields: readonly string[]) => {
    const token = resolveBoundToken(payload, node, tokenFields, tokensFile);
    styles.push({ property, value: token ? { computed, token } : { computed } });
  };

  if (node.layout && node.layout.mode !== 'NONE') {
    if (node.layout.mode === 'GRID') {
      push('display', 'grid', []);
    } else {
      push('display', 'flex', []);
      push('flex-direction', node.layout.mode === 'HORIZONTAL' ? 'row' : 'column', []);
    }
    if (node.layout.primaryAlign !== 'SPACE_BETWEEN' && typeof node.layout.gap === 'number' && node.layout.gap > 0) {
      push('gap', `${round(node.layout.gap)}px`, ['itemSpacing']);
    }
    if (node.layout.wrap) {
      push('flex-wrap', 'wrap', []);
    }
    if (node.layout.primaryAlign && PRIMARY_ALIGN_MAP[node.layout.primaryAlign]) {
      const justify = PRIMARY_ALIGN_MAP[node.layout.primaryAlign]!;
      if (!isNothingStyleValue('justify-content', justify)) {
        push('justify-content', justify, []);
      }
    }
    if (node.layout.counterAlign && COUNTER_ALIGN_MAP[node.layout.counterAlign]) {
      push('align-items', COUNTER_ALIGN_MAP[node.layout.counterAlign]!, []);
    }
    if (node.layout.padding && node.layout.padding.some(p => p > 0)) {
      push('padding', formatBoxPadding(node.layout.padding), ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']);
    }
  }

  // Informational sizes (check.ts skips width/height when origin === 'figma' so responsive builds never drift falsely)
  if (node.size) {
    if (node.size.sizingH === 'FIXED') push('width', `${round(node.size.width)}px`, ['width']);
    if (node.size.sizingV === 'FIXED') push('height', `${round(node.size.height)}px`, ['height']);
  }

  const fill = visibleSolid(node.style?.fills);
  if (fill?.color) {
    const hex = figmaColorToCss(fill.color, fill.opacity);
    push(node.type === 'TEXT' ? 'color' : 'background-color', hex, ['fills']);
  }

  const stroke = visibleSolid(node.style?.strokes);
  if (stroke?.color && (node.style?.strokeWeight ?? 0) > 0) {
    const hex = figmaColorToCss(stroke.color, stroke.opacity);
    push('border', `${round(node.style!.strokeWeight!)}px solid ${hex}`, ['strokes', 'strokeWeight']);
  }

  if (node.style?.radius && node.style.radius.some(r => r > 0)) {
    push('border-radius', formatBoxRadius(node.style.radius), ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius']);
  }

  if (typeof node.style?.opacity === 'number' && node.style.opacity < 1) {
    push('opacity', round(node.style.opacity, 2), ['opacity']);
  }

  const shadows = (node.style?.effects ?? []).filter(
    e => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW')
  );
  if (shadows.length > 0) {
    const shadowText = shadows
      .map(s => {
        const inset = s.type === 'INNER_SHADOW' ? 'inset ' : '';
        const x = `${round(s.offset?.x ?? 0)}px`;
        const y = `${round(s.offset?.y ?? 0)}px`;
        const blur = `${round(s.radius ?? 0)}px`;
        const spread = s.spread ? ` ${round(s.spread)}px` : '';
        const col = s.color ? ` ${figmaColorToCss(s.color)}` : '';
        return `${inset}${x} ${y} ${blur}${spread}${col}`.trim();
      })
      .join(', ');
    push('box-shadow', shadowText, ['effects']);
  }

  if (node.text) {
    if (node.text.fontFamily) {
      const cleanFam = sanitizeFigmaLabel(node.text.fontFamily, 120).replace(/[;,"\\]/g, ' ').replace(/\s+/g, ' ').trim();
      push('font-family', `"${cleanFam}"`, ['fontFamily']);
    }
    if (typeof node.text.fontSize === 'number') push('font-size', `${round(node.text.fontSize)}px`, ['fontSize']);
    const w = resolveFigmaWeightNumber(node.text.fontWeight, node.text.fontStyle);
    if (w !== undefined) push('font-weight', String(w), ['fontStyle', 'fontWeight']);
    if (node.text.lineHeight) {
      if (node.text.lineHeight.unit === 'AUTO') {
        push('line-height', 'normal', ['lineHeight']);
      } else if (typeof node.text.lineHeight.value === 'number') {
        const lh = node.text.lineHeight.unit === 'PERCENT'
          ? round(node.text.lineHeight.value / 100, 3)
          : `${round(node.text.lineHeight.value)}px`;
        push('line-height', lh, ['lineHeight']);
      }
    }
    if (node.text.letterSpacing && node.text.letterSpacing.value !== 0) {
      const ls = node.text.letterSpacing.unit === 'PERCENT'
        ? `${round(node.text.letterSpacing.value / 100, 4)}em`
        : `${round(node.text.letterSpacing.value)}px`;
      push('letter-spacing', ls, ['letterSpacing']);
    }
    if (node.text.textCase === 'UPPER') push('text-transform', 'uppercase', []);
    else if (node.text.textCase === 'LOWER') push('text-transform', 'lowercase', []);
    else if (node.text.textCase === 'TITLE') push('text-transform', 'capitalize', []);
    if (node.text.decoration === 'UNDERLINE') push('text-decoration', 'underline', []);
    else if (node.text.decoration === 'STRIKETHROUGH') push('text-decoration', 'line-through', []);
    if (node.text.textAlign === 'CENTER') push('text-align', 'center', []);
    else if (node.text.textAlign === 'RIGHT') push('text-align', 'right', []);
    else if (node.text.textAlign === 'JUSTIFIED') push('text-align', 'justify', []);
    else if (node.text.textAlign === 'LEFT') push('text-align', 'left', []);
  }

  return styles;
}

function collectDescendants(nodes: readonly FigmaNode[], rootId: string): FigmaNode[] {
  const byParent = new Map<string, FigmaNode[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }
  const out: FigmaNode[] = [];
  const walk = (id: string, depth: number) => {
    if (depth > 8) return;
    for (const child of byParent.get(id) ?? []) {
      out.push(child);
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 0);
  return out;
}

function collectUsedTokens(
  payload: FigmaImportPayload,
  nodes: readonly FigmaNode[],
  tokensFile?: FigmaTokensFile
): { token: string; value: string; usedFor: string[] }[] {
  if (!tokensFile) return [];
  const acc = new Map<string, { value: string; usedFor: Set<string> }>();
  for (const n of nodes) {
    if (!n.bound) continue;
    for (const [field, ids] of Object.entries(n.bound)) {
      if (field === 'itemSpacing' && n.layout?.primaryAlign === 'SPACE_BETWEEN') continue;
      for (const id of ids) {
        const v = payload.variables.find(x => x.id === id);
        if (!v) continue;
        const entry = tokensFile.tokens[tokenIdentityKey(payload.figma.fileKey, v)];
        if (entry?.status !== 'mapped' || !entry.code?.token) continue;
        const tok = acc.get(entry.code.token) ?? { value: entry.value, usedFor: new Set<string>() };
        tok.usedFor.add(field);
        acc.set(entry.code.token, tok);
      }
    }
  }
  return [...acc.entries()].map(([token, info]) => ({
    token,
    value: info.value,
    usedFor: [...info.usedFor]
  }));
}

const INITIAL_UNSET_VALUE: Readonly<Record<string, string>> = {
  gap: '0px',
  'row-gap': '0px',
  'column-gap': '0px',
  'flex-wrap': 'nowrap',
  'justify-content': 'normal',
  'align-items': 'normal',
  'flex-direction': 'row',
  'background-color': 'transparent',
  border: 'none',
  'border-radius': '0px',
  opacity: '1',
  'box-shadow': 'none',
  'text-decoration': 'none',
  'text-align': 'start',
  'text-transform': 'none'
};

function buildComponentCapture(
  payload: FigmaImportPayload,
  representative: FigmaNode,
  variantNodes: readonly FigmaNode[],
  ruleSlug: string,
  meta: Omit<CaptureMeta, 'name' | 'scope' | 'type' | 'selector'>,
  selector: string | undefined,
  tokensFile?: FigmaTokensFile,
  responsive?: ComponentCapture['responsive']
): ComponentCapture {
  const buildNodeAnatomy = (rootNode: FigmaNode) => {
    const desc = collectDescendants(payload.nodes, rootNode.id);
    const usedNames = new Set<string>(['container']);
    const partName = (label: string) => {
      let base = toCaptureName(sanitizeFigmaLabel(label));
      if (base === 'container') base = 'container-inner';
      let candidate = base;
      let n = 2;
      while (usedNames.has(candidate)) {
        candidate = `${base}-${n++}`;
      }
      usedNames.add(candidate);
      return candidate;
    };
    const partForNode = (n: FigmaNode, isRoot: boolean) => ({
      part: isRoot ? 'container' : partName(n.name),
      element: nodeElementLabel(n),
      styles: nodeStyles(n, payload, tokensFile)
    });
    return {
      descendants: desc,
      anatomy: [
        partForNode(rootNode, true),
        ...desc.slice(0, 24).map(d => partForNode(d, false))
      ]
    };
  };

  const { descendants, anatomy } = buildNodeAnatomy(representative);

  // If multiple sibling frames/instances were grouped as one component, capture container & child-part differences as Variants
  let variants: ComponentCapture['variants'];
  if (variantNodes.length > 1) {
    const formatVariantProps = (vn: FigmaNode): string => {
      if (!vn.component?.variant) return '';
      return Object.entries(vn.component.variant)
        .filter(([k, v]) => k.trim() && String(v).trim())
        .map(([k, v]) => `${sanitizeFigmaLabel(k, 60)}=${sanitizeFigmaLabel(String(v), 60)}`)
        .join(', ');
    };
    const variantPropsNames = variantNodes.map(formatVariantProps);
    const propsDiffer = variantPropsNames.every(Boolean) && new Set(variantPropsNames).size > 1;
    const rawNames = variantNodes.map(vn => sanitizeFigmaLabel(vn.name, 80));
    const namesDiffer = new Set(rawNames).size > 1;
    const usedVariantNames = new Set<string>();

    const variantAnatomies = variantNodes.map(vn => buildNodeAnatomy(vn).anatomy);

    // Properties present on `anatomy` where at least one variant falls back to CSS default (unset / nothing)
    // must not be baked into shared `## Anatomy`; hoist them to only the variants that actually set them
    // so CSS defaults (e.g. `justify-content flex-start`) never appear in variant labels or Differences.
    const variantPairs = variantAnatomies.map(vnAnatomy => pairPartsByPositionAndKind(anatomy, vnAnatomy).pairs);
    for (const basePart of anatomy) {
      basePart.styles = basePart.styles.filter(bs => {
        if (bs.property === 'width' || bs.property === 'height') return true;
        if (isNothingStyleValue(bs.property, bs.value.computed) && !bs.value.token) return false;
        const everyVariantSetsNonDefault = variantPairs.every(pairs => {
          const pair = pairs.find(p => p.want === basePart);
          if (!pair) return true;
          const match = pair.have.styles.find(s => s.property === bs.property);
          return Boolean(match && (Boolean(match.value.token) || !isNothingStyleValue(match.property, match.value.computed)));
        });
        return everyVariantSetsNonDefault;
      });
    }

    const computedDiffs = variantNodes.map((_, idx) => {
      const pairs = variantPairs[idx]!;
      const differences: { property: string; value: { computed: string; token?: string } }[] = [];
      for (const { want: basePart, have: vnPart } of pairs) {
        const prefix = basePart.part === 'container' ? '' : `${basePart.part} `;
        const baseMap = new Map(basePart.styles.map(s => [s.property, s.value.computed]));
        for (const s of vnPart.styles) {
          if (s.property === 'width' || s.property === 'height') continue;
          if (!s.value.token && isNothingStyleValue(s.property, s.value.computed)) continue;
          if (baseMap.get(s.property) !== s.value.computed) {
            differences.push({ property: `${prefix}${s.property}`, value: s.value });
          }
        }
        for (const bs of basePart.styles) {
          if (bs.property === 'width' || bs.property === 'height') continue;
          const unsetVal = INITIAL_UNSET_VALUE[bs.property] ?? 'none';
          if (isNothingStyleValue(bs.property, unsetVal)) continue;
          if (!vnPart.styles.some(x => x.property === bs.property) && !isNothingStyleValue(bs.property, bs.value.computed)) {
            differences.push({
              property: `${prefix}${bs.property}`,
              value: { computed: unsetVal }
            });
          }
        }
      }
      return differences;
    });

    const pickVariantName = (idx: number, diffs: { property: string; value: { computed: string; token?: string } }[]): string => {
      // Label order: Figma variant properties ("Tone=Moss, Layout=Compact"); else layer names if they differ;
      // else differing values (token names where they exist, up to 3 then +N more) or "the base design".
      const raw = propsDiffer
        ? variantPropsNames[idx]!
        : namesDiffer
          ? rawNames[idx]!
          : summarizeVariantDifferences(diffs.map(d => ({ property: d.property, value: d.value.computed, token: d.value.token })));
      let candidate = raw;
      let n = 2;
      while (usedVariantNames.has(candidate)) candidate = `${raw} (${n++})`;
      usedVariantNames.add(candidate);
      return candidate;
    };

    variants = variantNodes.map((vn, idx) => {
      const differences = computedDiffs[idx]!;
      return {
        name: pickVariantName(idx, differences),
        count: 1,
        selector: figmaNodeUrl(payload.figma.fileKey, vn.id),
        differences
      };
    });
  }

  return {
    meta: {
      ...meta,
      name: ruleSlug,
      scope: 'component',
      type: toCaptureName(sanitizeFigmaLabel(representative.component?.name ?? representative.name)),
      ...(selector ? { selector } : {})
    },
    tokens: collectUsedTokens(payload, [representative, ...descendants], tokensFile),
    anatomy,
    states: [],
    motion: [],
    ...(responsive ? { responsive } : {}),
    ...(variants ? { variants } : {})
  };
}

function normalizeRepeatLabel(name: string): string {
  return toCaptureName(sanitizeFigmaLabel(name)).replace(/-/g, '');
}

interface ComponentSelectionTree {
  candidates: FigmaNode[];
  walkedIntoIds: Set<string>;
  childrenByParent: Map<string, FigmaNode[]>;
}

function selectComponentTree(payload: FigmaImportPayload): ComponentSelectionTree {
  const rootId = normalizeFrameNodeId(payload.figma.frameNodeId);
  const childrenByParent = new Map<string, FigmaNode[]>();
  const parentById = new Map<string, string | undefined>();
  for (const n of payload.nodes) {
    parentById.set(n.id, n.parentId);
    if (!n.parentId) continue;
    const list = childrenByParent.get(n.parentId) ?? [];
    list.push(n);
    childrenByParent.set(n.parentId, list);
  }

  // Collect descendants reachable under rootId to find repeated groups across the whole imported frame
  const reachable: FigmaNode[] = [];
  const collectReachable = (id: string) => {
    for (const child of childrenByParent.get(id) ?? []) {
      reachable.push(child);
      collectReachable(child.id);
    }
  };
  collectReachable(rootId);

  // 1. Find repeated groups: repeated frames with children (same normalized label + structural signature) and repeated instances
  const rawGroups = new Map<string, FigmaNode[]>();
  for (const n of reachable) {
    const hasChildren = (childrenByParent.get(n.id)?.length ?? 0) > 0;
    if (n.type === 'INSTANCE') {
      const key = n.component?.key
        ? `inst-key:${n.component.key}`
        : n.component?.id
          ? `inst-id:${n.component.id}`
          : `inst-name:${normalizeRepeatLabel(n.component?.name ?? n.name)}`;
      const list = rawGroups.get(key) ?? [];
      list.push(n);
      rawGroups.set(key, list);
    } else if ((n.type === 'FRAME' || n.type === 'GROUP') && hasChildren && !n.component) {
      const sig = computeStructureSignature(payload.nodes, n.id);
      const key = `frame:${normalizeRepeatLabel(n.name)}::${sig}`;
      const list = rawGroups.get(key) ?? [];
      list.push(n);
      rawGroups.set(key, list);
    }
  }

  const candidateGroups = [...rawGroups.values()].filter(g => g.length >= 2);
  const groupMemberSets = candidateGroups.map(g => new Set(g.map(n => n.id)));

  // 2. Keep only outermost groups (ignore groups whose members all sit inside members of another group)
  const hasAncestorIn = (nodeId: string, set: ReadonlySet<string>): boolean => {
    let curr = parentById.get(nodeId);
    let steps = 0;
    while (curr && steps++ < 64) {
      if (set.has(curr)) return true;
      curr = parentById.get(curr);
    }
    return false;
  };
  const outermostMemberIds = new Set<string>();
  candidateGroups.forEach((group, idx) => {
    const nested = candidateGroups.some((_, otherIdx) =>
      otherIdx !== idx && group.every(m => hasAncestorIn(m.id, groupMemberSets[otherIdx]!))
    );
    if (!nested) {
      for (const m of group) outermostMemberIds.add(m.id);
    }
  });

  // 3. Mark frames that contain a member of a repeated group (at any depth) and aren't members themselves
  const containsRepeatedMember = new Set<string>();
  for (const memberId of outermostMemberIds) {
    let curr = parentById.get(memberId);
    let steps = 0;
    while (curr && curr !== rootId && steps++ < 64) {
      containsRepeatedMember.add(curr);
      curr = parentById.get(curr);
    }
  }

  // Distinguish a repeated-group layout container (Metrics Grid, Metric Column) from a pure depth-0 wrapper (Content Container)
  const isRepeatedContainer = (nodeId: string): boolean => {
    if (!containsRepeatedMember.has(nodeId) || outermostMemberIds.has(nodeId)) return false;
    const kids = childrenByParent.get(nodeId) ?? [];
    return kids.some(k => outermostMemberIds.has(k.id))
      || kids.every(k => containsRepeatedMember.has(k.id));
  };

  // 4. Walk frame up to depth 3: walk into repeated-group containers & pure depth-0 wrappers; collect candidates
  const candidates: FigmaNode[] = [];
  const walkedIntoIds = new Set<string>();
  const walk = (parentId: string, depth: number) => {
    if (depth > 3) return;
    for (const child of childrenByParent.get(parentId) ?? []) {
      const hasChildren = (childrenByParent.get(child.id)?.length ?? 0) > 0;
      if (outermostMemberIds.has(child.id)) {
        candidates.push(child);
        continue;
      }
      if (containsRepeatedMember.has(child.id)) {
        if (isRepeatedContainer(child.id) || !(depth === 0 && isPureLayoutWrapper(child, childrenByParent))) {
          walkedIntoIds.add(child.id);
        }
        walk(child.id, depth + 1);
        continue;
      }
      if (child.type === 'INSTANCE' || child.type === 'COMPONENT') {
        candidates.push(child);
        continue;
      }
      if ((child.type === 'FRAME' || child.type === 'GROUP') && hasChildren) {
        if (depth >= 1 || !isPureLayoutWrapper(child, childrenByParent)) {
          candidates.push(child);
          continue;
        }
      }
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 0);
  return { candidates, walkedIntoIds, childrenByParent };
}

/** Identify component candidates directly inside a frame (components, instances, repeated frames/groups, or child frames with children). */
export function selectComponentNodes(payload: FigmaImportPayload): FigmaNode[] {
  return selectComponentTree(payload).candidates;
}

function isPureLayoutWrapper(node: FigmaNode, childrenByParent: ReadonlyMap<string, readonly FigmaNode[]>): boolean {
  const hasVisual = Boolean(visibleSolid(node.style?.fills) || visibleSolid(node.style?.strokes) || (node.style?.effects?.length ?? 0) > 0);
  const children = childrenByParent.get(node.id) ?? [];
  return !hasVisual && children.length > 0 && children.every(c => c.type === 'FRAME' || c.type === 'INSTANCE' || c.type === 'COMPONENT');
}

function buildSystems(
  payload: FigmaImportPayload,
  meta: Omit<CaptureMeta, 'name' | 'scope' | 'type' | 'selector'>,
  tokensFile?: FigmaTokensFile
): Pick<NormalizedFigmaOutput, 'typography' | 'color' | 'spacing'> {
  const textNodes = payload.nodes.filter(n => n.type === 'TEXT' && n.text?.fontFamily && typeof n.text.fontSize === 'number');
  const familyCounts = new Map<string, number>();
  const sizeCounts = new Map<number, number>();
  const rolesMap = new Map<string, { style: TextStyle; count: number; elements: Set<string> }>();

  for (const n of textNodes) {
    const t = n.text!;
    const family = sanitizeFigmaLabel(t.fontFamily!, 120).replace(/[;,"\\]/g, ' ').replace(/\s+/g, ' ').trim();
    const size = t.fontSize!;
    const weight = resolveFigmaWeightNumber(t.fontWeight, t.fontStyle) ?? 400;
    const lh = t.lineHeight?.unit === 'PIXELS' && t.lineHeight.value
      ? `${round(t.lineHeight.value)}px`
      : t.lineHeight?.unit === 'PERCENT' && t.lineHeight.value
        ? round(t.lineHeight.value / 100, 3)
        : 'normal';
    const ls = t.letterSpacing
      ? (t.letterSpacing.unit === 'PERCENT'
          ? `${round(t.letterSpacing.value / 100, 4)}em`
          : `${round(t.letterSpacing.value)}px`)
      : '0px';
    const fill = visibleSolid(n.style?.fills);
    const colorHex = fill?.color ? figmaColorToCss(fill.color, fill.opacity) : '#2b2b2b';

    familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
    sizeCounts.set(size, (sizeCounts.get(size) ?? 0) + 1);

    const roleSlug = toCaptureName(sanitizeFigmaLabel(n.textStyle?.name ?? n.name));
    const key = `${roleSlug}:${family}:${size}:${weight}`;
    const existing = rolesMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.elements.add(sanitizeFigmaLabel(n.name));
    } else {
      const sizeToken = resolveBoundToken(payload, n, ['fontSize'], tokensFile);
      const familyToken = resolveBoundToken(payload, n, ['fontFamily'], tokensFile);
      const colorToken = resolveBoundToken(payload, n, ['fills'], tokensFile);
      const lhToken = resolveBoundToken(payload, n, ['lineHeight'], tokensFile);
      rolesMap.set(key, {
        style: {
          family: familyToken ? { computed: family, token: familyToken } : { computed: family },
          size: sizeToken ? { computed: `${round(size)}px`, token: sizeToken } : { computed: `${round(size)}px` },
          weight: { computed: String(weight) },
          lineHeight: lhToken ? { computed: lh, token: lhToken } : { computed: lh },
          letterSpacing: { computed: ls },
          color: colorToken ? { computed: colorHex, token: colorToken } : { computed: colorHex }
        },
        count: 1,
        elements: new Set([sanitizeFigmaLabel(n.name)])
      });
    }
  }

  const usedRoleSlugs = new Set<string>();
  const typography: TypographySystem | null = rolesMap.size
    ? {
        meta: { ...meta, name: 'figma-typography', scope: 'system', type: 'typography' },
        roles: [...rolesMap.entries()].map(([k, v]) => {
          let role = k.split(':')[0]!;
          let i = 2;
          while (usedRoleSlugs.has(role)) role = `${k.split(':')[0]!}-${i++}`;
          usedRoleSlugs.add(role);
          return {
            role,
            style: v.style,
            count: v.count,
            elements: [...v.elements]
          };
        }),
        families: [...familyCounts.entries()].map(([family, count]) => ({ family, count })),
        scale: [...sizeCounts.entries()].sort((a, b) => b[0] - a[0]).map(([sz, count]) => ({ size: { computed: `${round(sz)}px` }, count }))
      }
    : null;

  const colorAcc = new Map<string, { role: ColorRole; value: string; token?: string; count: number; props: Set<string> }>();
  const addColor = (role: ColorRole, hex: string, prop: string, token?: string) => {
    const key = `${role}:${hex}`;
    const entry = colorAcc.get(key) ?? { role, value: hex, token, count: 0, props: new Set() };
    entry.count += 1;
    entry.props.add(prop);
    if (token && !entry.token) entry.token = token;
    colorAcc.set(key, entry);
  };

  for (const n of payload.nodes) {
    const fill = visibleSolid(n.style?.fills);
    if (fill?.color) {
      const role: ColorRole = n.type === 'TEXT' ? 'text' : 'background';
      const prop = n.type === 'TEXT' ? 'color' : 'background-color';
      addColor(role, figmaColorToCss(fill.color, fill.opacity), prop, resolveBoundToken(payload, n, ['fills'], tokensFile));
    }
    const stroke = visibleSolid(n.style?.strokes);
    if (stroke?.color) {
      addColor('border', figmaColorToCss(stroke.color, stroke.opacity), 'border-color', resolveBoundToken(payload, n, ['strokes'], tokensFile));
    }
  }

  const colorTokensList: { token: string; value: string; count: number }[] = [];
  if (tokensFile) {
    for (const v of payload.variables.filter(x => x.type === 'COLOR')) {
      const entry = tokensFile.tokens[tokenIdentityKey(payload.figma.fileKey, v)];
      if (entry?.status === 'mapped' && entry.code?.token) {
        colorTokensList.push({ token: entry.code.token, value: formatVariableValue(v, payload.variables), count: 1 });
      }
    }
  }

  const color: ColorSystem | null = colorAcc.size
    ? {
        meta: { ...meta, name: 'figma-color', scope: 'system', type: 'color' },
        roles: [...colorAcc.values()].map(c => ({
          role: c.role,
          value: c.token ? { computed: c.value, token: c.token } : { computed: c.value },
          count: c.count,
          properties: [...c.props]
        })),
        tokens: colorTokensList
      }
    : null;

  const spacingCounts = new Map<number, { count: number; token?: string }>();
  const addSpace = (px: number, token?: string) => {
    if (!Number.isFinite(px) || px <= 0) return;
    const rounded = Number(px.toFixed(2));
    const entry = spacingCounts.get(rounded) ?? { count: 0, token };
    entry.count += 1;
    if (token && !entry.token) entry.token = token;
    spacingCounts.set(rounded, entry);
  };
  for (const n of payload.nodes) {
    if (n.layout?.primaryAlign !== 'SPACE_BETWEEN' && n.layout?.gap) {
      addSpace(n.layout.gap, resolveBoundToken(payload, n, ['itemSpacing'], tokensFile));
    }
    if (n.layout?.padding) {
      for (const p of n.layout.padding) {
        addSpace(p, resolveBoundToken(payload, n, ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'], tokensFile));
      }
    }
  }

  const spacing: SpacingSystem | null = spacingCounts.size
    ? {
        meta: { ...meta, name: 'figma-spacing', scope: 'system', type: 'spacing' },
        scale: [...spacingCounts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([px, info]) => ({
            value: info.token ? { computed: `${round(px)}px`, token: info.token } : { computed: `${round(px)}px` },
            count: info.count
          })),
        baseUnit: { px: 4, share: 1 },
        outliers: []
      }
    : null;

  return {
    typography: typography ? { fileName: figmaCaptureFileName('system', 'typography'), capture: typography } : null,
    color: color ? { fileName: figmaCaptureFileName('system', 'color'), capture: color } : null,
    spacing: spacing ? { fileName: figmaCaptureFileName('system', 'spacing'), capture: spacing } : null
  };
}

/**
 * Convert a validated Figma payload into Luci ComponentCapture, SectionCapture, and System captures.
 * Selector is omitted on components until matched to built code (origin: 'figma' permits selector-less files).
 */
export function normalizeFigmaPayload(
  payload: FigmaImportPayload,
  options: FigmaNormalizeOptions = {}
): NormalizedFigmaOutput {
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const metaBase: Omit<CaptureMeta, 'name' | 'scope' | 'type' | 'selector'> = {
    source: figmaCaptureSource(payload.figma.fileKey),
    captured: date,
    method: 'imported',
    origin: 'figma'
  };

  const rootId = normalizeFrameNodeId(payload.figma.frameNodeId);
  const root = payload.nodes.find(n => n.id === rootId);
  const frameWidth = root?.size?.width && Number.isFinite(root.size.width) && Math.round(root.size.width) > 0
    ? Math.round(root.size.width)
    : undefined;
  const frameResponsive: ComponentCapture['responsive'] | undefined = frameWidth
    ? { widths: [frameWidth], queries: [], source: 'figma-frame', changes: [] }
    : undefined;

  const { candidates, walkedIntoIds, childrenByParent } = selectComponentTree(payload);
  const usedFiles = new Set<string>(options.takenFileNames ?? []);
  const allocSlug = (label: string, scope: 'component' | 'section' = 'component') => {
    const base = toCaptureName(sanitizeFigmaLabel(label));
    let next = base;
    let n = 2;
    while (usedFiles.has(figmaCaptureFileName(scope, next))) next = `${base}-${n++}`;
    usedFiles.add(figmaCaptureFileName(scope, next));
    return next;
  };

  const components: NormalizedFigmaOutput['components'] = [];
  const compByNodeId = new Map<string, NormalizedFigmaOutput['components'][number]>();
  const handledNodeIds = new Set<string>();

  if (options.groups) {
    for (const [groupSlug, groupNodes] of options.groups.entries()) {
      if (!groupNodes.length) continue;
      for (const gn of groupNodes) handledNodeIds.add(gn.id);
      const rep = groupNodes[0]!;
      const layerKey = layerIdentityKey(payload.figma.fileKey, rep);
      const existing = options.layersFile?.layers[layerKey];
      const ruleFile = existing?.match?.rule ?? figmaCaptureFileName('component', allocSlug(groupSlug));
      const slug = ruleFile.replace(/^figma-com\.component\./, '').replace(/\.design\.md$/, '');
      const compItem = {
        fileName: ruleFile,
        layerKey,
        capture: buildComponentCapture(payload, rep, groupNodes, slug, metaBase, existing?.match?.code?.selector, options.tokensFile, frameResponsive)
      };
      components.push(compItem);
      for (const gn of groupNodes) compByNodeId.set(gn.id, compItem);
    }
  }

  for (const node of candidates) {
    if (handledNodeIds.has(node.id)) continue;
    const layerKey = layerIdentityKey(payload.figma.fileKey, node);
    // Skip re-emitting duplicates of the same library/local component unless it's the first occurrence
    if (handledNodeIds.has(layerKey)) continue;
    handledNodeIds.add(node.id);
    handledNodeIds.add(layerKey);
    const existing = options.layersFile?.layers[layerKey];
    const ruleFile = existing?.match?.rule ?? figmaCaptureFileName('component', allocSlug(node.component?.name ?? node.name));
    const slug = ruleFile.replace(/^figma-com\.component\./, '').replace(/\.design\.md$/, '');
    const sameIdentity = candidates.filter(c => layerIdentityKey(payload.figma.fileKey, c) === layerKey);
    const compItem = {
      fileName: ruleFile,
      layerKey,
      capture: buildComponentCapture(payload, node, sameIdentity, slug, metaBase, existing?.match?.code?.selector, options.tokensFile, frameResponsive)
    };
    components.push(compItem);
    for (const sn of sameIdentity) compByNodeId.set(sn.id, compItem);
  }

  let section: NormalizedFigmaOutput['section'] = null;
  if (root) {
    const existingSectionFile = options.sectionFileName
      ?? options.layersFile?.files[payload.figma.fileKey]?.frames[rootId]?.sectionRule;
    const sectionFile = existingSectionFile || figmaCaptureFileName('section', allocSlug(root.name, 'section'));
    const frameSlug = sectionFile.replace(/^figma-com\.section\./, '').replace(/\.design\.md$/, '');
    const structure: SectionCapture['structure'] = [
      {
        depth: 0,
        part: 'container',
        element: nodeElementLabel(root),
        styles: nodeStyles(root, payload, options.tokensFile)
      }
    ];
    const usedPartSlugs = new Set<string>(['container']);
    const allocPart = (label: string) => {
      const base = toCaptureName(sanitizeFigmaLabel(label));
      let next = base;
      let n = 2;
      while (usedPartSlugs.has(next)) next = `${base}-${n++}`;
      usedPartSlugs.add(next);
      return next;
    };
    const walkedIntoNodes: FigmaNode[] = [];
    const usedComponents = new Map<string, { name: string; type: string; file: string; count: number; variants: number }>();
    const candidateIdSet = new Set(candidates.map(c => c.id));

    const emitSectionChildren = (parentId: string, sectionDepth: number, parentPart: string) => {
      const siblingRowByFile = new Map<string, SectionCapture['structure'][number]>();
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (candidateIdSet.has(child.id)) {
          const comp = compByNodeId.get(child.id);
          if (!comp) continue;
          const compName = comp.capture.meta.name;
          const existing = usedComponents.get(comp.fileName);
          if (existing) {
            existing.count += 1;
          } else {
            usedComponents.set(comp.fileName, {
              name: compName,
              type: comp.capture.meta.type,
              file: comp.fileName,
              count: 1,
              variants: Math.max(1, comp.capture.variants?.length ?? 1)
            });
          }
          const sib = siblingRowByFile.get(comp.fileName);
          if (sib) {
            sib.count = (sib.count ?? 1) + 1;
          } else {
            const row: SectionCapture['structure'][number] = {
              depth: sectionDepth,
              part: compName,
              parent: parentPart,
              element: 'div (component)',
              styles: [],
              component: { name: compName, file: comp.fileName }
            };
            siblingRowByFile.set(comp.fileName, row);
            structure.push(row);
          }
        } else if (walkedIntoIds.has(child.id)) {
          walkedIntoNodes.push(child);
          const part = allocPart(child.name);
          structure.push({
            depth: sectionDepth,
            part,
            parent: parentPart,
            element: nodeElementLabel(child),
            styles: nodeStyles(child, payload, options.tokensFile)
          });
          emitSectionChildren(child.id, sectionDepth + 1, part);
        } else {
          emitSectionChildren(child.id, sectionDepth, parentPart);
        }
      }
    };
    emitSectionChildren(rootId, 1, 'container');

    section = {
      fileName: sectionFile,
      capture: {
        meta: { ...metaBase, name: frameSlug, scope: 'section', type: 'section' },
        tokens: collectUsedTokens(payload, [root, ...walkedIntoNodes], options.tokensFile),
        structure,
        components: [...usedComponents.values()],
        ...(frameResponsive ? { responsive: frameResponsive } : {})
      }
    };
  }

  const systems = buildSystems(payload, metaBase, options.tokensFile);

  return {
    components,
    section,
    ...systems
  };
}
