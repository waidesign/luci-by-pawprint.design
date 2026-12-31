/**
 * Blink collateral classifier (v0.9, Milestone 1).
 * Pure and browser-safe: no Node, DOM, file system, or network imports.
 * Receives editedFiles as project-relative paths with '/' separators.
 */
import { z } from 'zod';
import { compareStyleMaps, type CheckOptions } from './check.js';
import { isPushBackReversed, type PushBackChange, type PushBackInside } from '../feedback/pushBack.js';

export const BLINK_DECLARED_PROPS = [
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'inset-block',
  'inset-inline',
  'transform',
  'translate',
  'z-index',
  'grid-template-columns',
  'grid-template-rows',
  'grid-template-areas',
  'grid-template',
  'grid',
  'flex-grow',
  'flex-shrink',
  'flex-basis'
] as const;

export const BLINK_VISUAL_PROPS = [
  'color',
  'background-color',
  'background-image',
  'opacity',
  'box-shadow',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'text-decoration-line',
  'gap',
  'row-gap',
  'column-gap',
  'display',
  'flex-direction',
  'flex-wrap',
  'align-items',
  'justify-content',
  'visibility'
] as const;

export const BLINK_TRACED_PROPS = [...BLINK_DECLARED_PROPS, ...BLINK_VISUAL_PROPS] as const;

export const BLINK_EXCLUDED_PROPS = [
  'cursor',
  'pointer-events',
  'user-select',
  'touch-action',
  'transition',
  'transition-property',
  'transition-duration',
  'transition-timing-function',
  'transition-delay',
  'transition-behavior',
  'will-change'
] as const;

export const BLINK_BG_IMAGE_MAX_LEN = 200;

/** Compact a traced style value, hashing long `background-image` strings (> 200 chars) to bound baseline size. */
export function compactBlinkStyleValue(prop: string, value: string): string {
  if (prop === 'background-image' && value.length > BLINK_BG_IMAGE_MAX_LEN) {
    return `hash:${hash64Hex(value)}`;
  }
  return value;
}

const BLINK_VISUAL_PROP_SET: ReadonlySet<string> = new Set(BLINK_VISUAL_PROPS);
const BLINK_TRACED_PROP_SET: ReadonlySet<string> = new Set(BLINK_TRACED_PROPS);
const BLINK_EXCLUDED_PROP_SET: ReadonlySet<string> = new Set(BLINK_EXCLUDED_PROPS);
const BLINK_TRACED_SHORTHAND_SET: ReadonlySet<string> = new Set([
  'padding',
  'margin',
  'inset',
  'border-color',
  'border-width',
  'border-style',
  'border-radius',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border',
  'gap',
  'grid-gap',
  'grid-row-gap',
  'grid-column-gap',
  'flex',
  'flex-flow',
  'grid-template'
]);

function isUntracedKeyIgnored(key: string): boolean {
  if (key.startsWith('::')) {
    const sep = key.indexOf('::', 2);
    const prop = sep >= 0 ? key.slice(sep + 2) : key;
    return BLINK_EXCLUDED_PROP_SET.has(prop);
  }
  return BLINK_TRACED_PROP_SET.has(key)
    || BLINK_EXCLUDED_PROP_SET.has(key)
    || BLINK_TRACED_SHORTHAND_SET.has(key);
}

export type BlinkCoverageReason = 'the rest are below the fold' | 'the page is too large';

export const BLINK_TEXT = {
  tabLabel: 'Changes',
  cleanSummary: 'Only the changes you asked for.',
  noVisibleChange: 'No visible change on this page.',
  /** The same when a file was edited. */
  noVisibleEdit: "No visible change on this page. Hover styles and code without a visual effect don't show here.",
  missingAnnotated: (name: string): string => `Can't find ${name.trim()} on this page.`,
  coverageLine: (checked: number, total: number, reason: BlinkCoverageReason): string =>
    `Checked ${checked} of ${total} elements (${reason}).`,
  sharedFileEdited: (file: string): string => `Changes not checked: a shared file was edited (${file})`,
  pageReloaded: 'Changes not checked: the page reloaded.',
  pageReloadedDuringTurn: "Changes not checked: the page reloaded during your agent's turn.",
  windowResizedDuringTurn: "Changes not checked: the window size changed during your agent's turn.",
  midTurnStopped: 'Your agent stopped mid-turn. Luci checks after your next turn, or press Keep changes.',
  editedPageDidNotUpdate: (file: string): string =>
    `Changes not checked: your agent edited ${file}, but the page didn't update.`,
  unsupportedDevServer: 'Changes not checked: side effects work with Vite apps for now.',
  guardError: "Changes not checked: Luci couldn't check your project's files.",
  missingEditList: "Changes not checked: Luci didn't get your agent's edit list.",
  changedOutsideAgent: (count: number, file: string): string =>
    count === 1
      ? `1 change not checked. ${file} was changed outside your agent.`
      : `${count} changes not checked. ${file} was changed outside your agent.`,
  changedByCommand: (count: number, file: string): string =>
    count === 1
      ? `1 change not checked. ${file} was changed by a command, so Luci couldn't check it.`
      : `${count} changes not checked. ${file} was changed by a command, so Luci couldn't check it.`,
  unattributedNotChecked: (count: number): string =>
    count === 1
      ? "1 change not checked. Luci couldn't tell which file it came from."
      : `${count} changes not checked. Luci couldn't tell which file they came from.`,
  untracedStyleChangeReason: (file: string): string =>
    `Luci can't check this style change from ${file} yet.`,
  untracedStyleChangeGroup: (count: number, file: string): string =>
    count === 1
      ? `1 change not checked. Luci can't check this style change from ${file} yet.`
      : `${count} changes not checked. Luci can't check these style changes from ${file} yet.`,
  /** In front of a headline while the agent still works (no headline starts with a name). */
  previewHeadline: (headline: string): string => `Preview: ${headline.charAt(0).toLowerCase()}${headline.slice(1)}`,
  previewDetail: 'Your agent is still working. Final results show when it finishes.',
  hooksMissingLead: "Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.",
  hooksMissingHint: 'Edit tracking works with Claude Code. Run luci init to turn it on.',
  headingSideEffects: (n: number): string => `Side effects (${n})`,
  headingAskedFor: (n: number): string => `Asked for (${n})`,
  headingMovedAlong: (n: number): string => `Moved along (${n})`,
  headingSharedChanges: (n: number): string => `What changed on this page (${n})`,
  sharedComponentM1: (component: string): string => `This changed because ${component} is used in other places too.`,
  sharedComponentM2: (component: string, places: number): string =>
    `This changed because ${component} is used in ${places} places.`,
  leakedRuleReason: (file: string): string => `This is in ${file}, which your agent didn't edit.`,
  /** Instead of `leakedRuleReason`, when no other edited file can explain it. */
  editedFileReason: (file: string): string => `This changed because of an edit in ${file}.`,
  descendantsChanged: (n: number): string =>
    n === 1 ? '1 element inside changed too.' : `${n} elements inside changed too.`,
  movedReason: (name: string, direction: string): string => `Moved because ${name} changed (${direction}).`,
  resizedReason: (name: string): string => `Resized because ${name} changed.`,
  changedReason: (name: string): string => `Changed because ${name} changed.`,
  pushBack: 'Push back',
  pushBackSending: 'Sending…',
  pushBackSent: 'Sent to your agent',
  pushBackCopied: 'Copied. Paste it to your agent.',
  pushBackFailed: "Couldn't send or copy. Select the text below and copy it.",
  seeMore: (count: number): string => `See more (${count})`,
  seeLess: 'See less',
  changedDifferentlyFromOthers: (count: number, component: string): string =>
    count === 1
      ? `Changed differently from the other ${component}.`
      : `Changed differently from the other ${count} ${component}s.`
} as const;

const FOUR_SIDE_SHORTHANDS: ReadonlyArray<{ name: string; props: readonly [string, string, string, string] }> = [
  { name: 'padding', props: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'] },
  { name: 'margin', props: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'] },
  { name: 'border-width', props: ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'] },
  { name: 'border-color', props: ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'] },
  { name: 'border-style', props: ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'] },
  { name: 'border-radius', props: ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'] }
];

function compactFourSides(t: string, r: string, b: string, l: string): string {
  if (t === r && r === b && b === l) return t;
  if (t === b && r === l) return `${t} ${r}`;
  if (r === l) return `${t} ${r} ${b}`;
  return `${t} ${r} ${b} ${l}`;
}

/** Format a map of changed CSS properties into a concise change line (e.g. `padding 8px 14px → 10px 18px`). */
export function formatBlinkStyleChanges(
  changes: Readonly<Record<string, { before: string; after: string }>>,
  beforeAll?: Readonly<Record<string, string>>,
  afterAll?: Readonly<Record<string, string>>
): string {
  const keys = Object.keys(changes);
  if (keys.length === 0) return '';
  const consumed = new Set<string>();
  const parts: string[] = [];

  for (const grp of FOUR_SIDE_SHORTHANDS) {
    const presentCount = grp.props.filter(p => p in changes).length;
    if (presentCount === 0) continue;
    const bSides = grp.props.map(p => changes[p]?.before ?? beforeAll?.[p] ?? '');
    const aSides = grp.props.map(p => changes[p]?.after ?? afterAll?.[p] ?? '');
    if (presentCount === 4 || (presentCount >= 2 && bSides.every(Boolean) && aSides.every(Boolean))) {
      for (const p of grp.props) consumed.add(p);
      const bVal = compactFourSides(bSides[0]!, bSides[1]!, bSides[2]!, bSides[3]!);
      const aVal = compactFourSides(aSides[0]!, aSides[1]!, aSides[2]!, aSides[3]!);
      if (bVal && aVal && bVal !== aVal) {
        parts.push(`${grp.name} ${bVal} → ${aVal}`);
      } else if (aVal) {
        parts.push(`${grp.name} ${aVal}`);
      }
    }
  }

  for (const prop of keys.filter(k => !consumed.has(k)).sort()) {
    const entry = changes[prop]!;
    if (entry.before && entry.after) {
      parts.push(`${prop} ${entry.before} → ${entry.after}`);
    } else if (entry.after) {
      parts.push(`${prop} ${entry.after}`);
    } else if (entry.before) {
      parts.push(`${prop} ${entry.before} → none`);
    }
  }
  return parts.join(', ');
}

/** Normalize a project-relative path to use '/' separators without leading './' or '/'. */
export function normalizeProjectPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

const SHARED_BASENAME_RE = /^(?:tokens\..+|theme\..+|globals\.css|global\.css|index\.css|app\.css|styles\.css|variables\.css|tailwind\.config\..+|postcss\.config\..+|vite\.config\..+|tsconfig.*\.json)$/i;
const SHARED_STYLE_DIR_RE = /(?:^|\/)(?:styles|theme|tokens)\/.*\.(?:css|scss|sass|less)$/i;
const SHARED_FOLDER_RE = /(?:^|\/)(?:i18n|locales|data|constants|utils|lib)\//i;

/** True when `file` matches shared-resource path or name conventions (clause C of the shared-file rule). */
export function matchesSharedResourceConvention(file: string): boolean {
  const norm = normalizeProjectPath(file);
  if (!norm) return false;
  const base = norm.split('/').pop() ?? norm;
  return SHARED_BASENAME_RE.test(base) || SHARED_STYLE_DIR_RE.test(norm) || SHARED_FOLDER_RE.test(norm);
}

export interface SharedFileContext {
  trackedOwnerFiles: ReadonlySet<string>;
  singleComponentStylesheets: ReadonlySet<string>;
}

/**
 * Exact shared-file rule (plan §3.2.1):
 *   ((F is NOT in any tracked element's ownerFiles chain) AND (F is NOT a stylesheet imported by only one component))
 *   OR (F matches shared-resource path/name conventions)
 */
export function isSharedFile(file: string, ctx: SharedFileContext): boolean {
  const norm = normalizeProjectPath(file);
  if (!norm) return false;
  const notInOwnerChain = !ctx.trackedOwnerFiles.has(norm);
  const notSingleComponentSheet = !ctx.singleComponentStylesheets.has(norm);
  return (notInOwnerChain && notSingleComponentSheet) || matchesSharedResourceConvention(norm);
}

export interface ElementIdentityParts {
  /** Structural key of the parent element (must NOT include textFingerprint or CSS classes). */
  parentKey: string;
  /** Nearest non-library component name, or lowercase tag name if none. */
  component: string;
  /** React fiber.key when present and non-null. */
  reactKey?: string | null;
  /** Project-relative source file with '/' separators. */
  sourceFile?: string | null;
  /** 0-based index among siblings under the same parent sharing (component, reactKey, sourceFile). */
  siblingIndex: number;
  /** Collapsed own/leaf text (first 80 chars), used ONLY on the leaf element, never in parentKey. */
  textFingerprint?: string;
  /** Source line number, used ONLY as a tiebreaker. */
  sourceLine?: number | null;
}

export interface ElementIdentityKey {
  structuralKey: string;
  textFingerprint: string;
  sourceLine: number | null;
}

/** A short hash of an element's whole text and the drawings of its icons. */
export function hashElementContent(text: string, drawings: readonly string[]): string {
  return hash64Hex([text, ...drawings].join('\0')).slice(0, 8);
}

function hash64Hex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 13;
  h2 = Math.imul(h2, 0x27d4eb2f);
  h2 ^= h2 >>> 16;

  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Build a fixed-size (>= 53-bit) class-free structural identity key used as this element's identity and its children's `parentKey`. */
export function buildStructuralKey(parts: Pick<ElementIdentityParts, 'parentKey' | 'component' | 'reactKey' | 'sourceFile' | 'siblingIndex'>): string {
  const fields = [
    parts.parentKey,
    parts.component,
    parts.reactKey ?? '',
    parts.sourceFile ? normalizeProjectPath(parts.sourceFile) : '',
    String(parts.siblingIndex)
  ];
  const encoded = fields.map(f => `${f.length}:${f}`).join('|');
  return hash64Hex(encoded);
}

/** Build the full class-free identity key (`structuralKey` excludes `textFingerprint` and `sourceLine`). */
export function buildElementIdentityKey(parts: ElementIdentityParts): ElementIdentityKey {
  return {
    structuralKey: buildStructuralKey(parts),
    textFingerprint: (parts.textFingerprint ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    sourceLine: typeof parts.sourceLine === 'number' ? parts.sourceLine : null
  };
}

export interface BlinkRuleMatch {
  sheetFile: string;
  ruleText: string;
}

export interface BlinkDeclaredProperty {
  value: string;
  unreadable?: boolean;
  rule?: BlinkRuleMatch;
  inline?: boolean;
  /** An `initial` on an inherited property that shows another value than the parent (or slot) shows. */
  differsFromParent?: boolean;
}

export interface BlinkElementState {
  liveId?: string;
  structuralKey: string;
  parentKey: string;
  name: string;
  component?: string;
  selector: string;
  sourceFile?: string | null;
  sourceLine?: number | null;
  ownerFiles: readonly string[];
  componentStylesheets?: readonly string[];
  rect: { left: number; top: number; width: number; height: number };
  containerId?: string;
  inFlexOrGrid?: boolean;
  domOrder: number;
  declared: Readonly<Record<string, BlinkDeclaredProperty>>;
  untracedDeclared?: Readonly<Record<string, BlinkDeclaredProperty>>;
  styles: Readonly<Record<string, string>>;
  classes: readonly string[];
  attributes: Readonly<Record<string, string>>;
  inlineStyle?: string;
  hasRuntimeStyleMutation?: boolean;
  ownText: string;
  textFingerprint?: string;
  /** Set on a component root with a long text or an icon: what `textFingerprint` doesn't hold. */
  contentHash?: string;
  matchedRules?: readonly BlinkRuleMatch[];
  animatedQuiet?: boolean;
  interactionProps?: readonly string[];
}

export interface MatchedElementPair<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>> {
  before: T;
  after: T;
  remounted: boolean;
}

export interface ElementMatchResult<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>> {
  matched: MatchedElementPair<T>[];
  ambiguousBefore: T[];
  ambiguousAfter: T[];
  removed: T[];
  added: T[];
}

function pairByTiebreaker<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>>(
  bList: T[],
  aList: T[],
  pickKey: (el: T) => string | null
): { paired: [T, T][]; remBefore: T[]; remAfter: T[] } {
  const bGroups = new Map<string, T[]>();
  const aGroups = new Map<string, T[]>();
  for (const b of bList) {
    const k = pickKey(b);
    if (k === null) continue;
    const g = bGroups.get(k) ?? [];
    g.push(b);
    bGroups.set(k, g);
  }
  for (const a of aList) {
    const k = pickKey(a);
    if (k === null) continue;
    const g = aGroups.get(k) ?? [];
    g.push(a);
    aGroups.set(k, g);
  }
  const paired: [T, T][] = [];
  const usedB = new Set<T>();
  const usedA = new Set<T>();
  for (const [k, bg] of bGroups) {
    const ag = aGroups.get(k);
    if (bg.length === 1 && ag && ag.length === 1) {
      paired.push([bg[0]!, ag[0]!]);
      usedB.add(bg[0]!);
      usedA.add(ag[0]!);
    }
  }
  return {
    paired,
    remBefore: bList.filter(b => !usedB.has(b)),
    remAfter: aList.filter(a => !usedA.has(a))
  };
}

export interface BlinkChunkOptions {
  chunkMs?: number;
  yieldFn?: () => Promise<void>;
}

const nowChunkMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
const defaultChunkYield = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function createChunkYielder(options?: BlinkChunkOptions): () => Promise<void> {
  const chunkMs = Math.min(40, Math.max(1, options?.chunkMs ?? 28));
  const yieldFn = options?.yieldFn ?? defaultChunkYield;
  let chunkStart = nowChunkMs();
  return async () => {
    if (nowChunkMs() - chunkStart >= chunkMs) {
      await yieldFn();
      chunkStart = nowChunkMs();
    }
  };
}

function pushToMapList<T>(map: Map<string, T[]>, key: string, item: T): void {
  const g = map.get(key);
  if (g) g.push(item);
  else map.set(key, [item]);
}

function matchLiveBeforeItem<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>>(
  b: T,
  liveBeforeCounts: ReadonlyMap<string, number>,
  liveAfter: ReadonlyMap<string, T[]>,
  matched: MatchedElementPair<T>[],
  usedB: Set<T>,
  usedA: Set<T>
): void {
  if (!b.liveId || liveBeforeCounts.get(b.liveId) !== 1) return;
  const ag = liveAfter.get(b.liveId);
  if (ag && ag.length === 1) {
    matched.push({ before: b, after: ag[0]!, remounted: false });
    usedB.add(b);
    usedA.add(ag[0]!);
  }
}

function resolveStructuralKeyGroup<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>>(
  key: string,
  bg: T[],
  aByKey: ReadonlyMap<string, T[]>,
  matched: MatchedElementPair<T>[],
  removed: T[],
  ambiguousBefore: T[],
  ambiguousAfter: T[]
): void {
  const ag = aByKey.get(key) ?? [];
  if (ag.length === 0) {
    removed.push(...bg);
    return;
  }
  if (bg.length === 1 && ag.length === 1) {
    matched.push({ before: bg[0]!, after: ag[0]!, remounted: true });
    return;
  }
  // Collision: tiebreak by leaf textFingerprint, then sourceLine
  const t1 = pairByTiebreaker(bg, ag, el => (el.textFingerprint ? el.textFingerprint : null));
  for (const [b, a] of t1.paired) matched.push({ before: b, after: a, remounted: true });
  if (t1.remBefore.length === 1 && t1.remAfter.length === 1) {
    matched.push({ before: t1.remBefore[0]!, after: t1.remAfter[0]!, remounted: true });
    return;
  }
  const t2 = pairByTiebreaker(t1.remBefore, t1.remAfter, el => (typeof el.sourceLine === 'number' ? String(el.sourceLine) : null));
  for (const [b, a] of t2.paired) matched.push({ before: b, after: a, remounted: true });
  if (t2.remBefore.length === 1 && t2.remAfter.length === 1) {
    matched.push({ before: t2.remBefore[0]!, after: t2.remAfter[0]!, remounted: true });
  } else {
    ambiguousBefore.push(...t2.remBefore);
    ambiguousAfter.push(...t2.remAfter);
  }
}

/**
 * Match elements between before and after using `liveId` (same DOM node via WeakMap) first,
 * then class-free `structuralKey`, breaking collisions only via `textFingerprint` and `sourceLine`.
 * Ambiguous matches (0 or >1 candidates after tiebreaking) are never guessed.
 */
export function matchBaselineElements<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>>(
  before: readonly T[],
  after: readonly T[]
): ElementMatchResult<T> {
  const matched: MatchedElementPair<T>[] = [];
  const usedB = new Set<T>();
  const usedA = new Set<T>();

  const liveAfter = new Map<string, T[]>();
  for (const a of after) {
    if (a.liveId) pushToMapList(liveAfter, a.liveId, a);
  }
  const liveBeforeCounts = new Map<string, number>();
  for (const b of before) {
    if (b.liveId) liveBeforeCounts.set(b.liveId, (liveBeforeCounts.get(b.liveId) ?? 0) + 1);
  }
  for (const b of before) {
    matchLiveBeforeItem(b, liveBeforeCounts, liveAfter, matched, usedB, usedA);
  }

  const bByKey = new Map<string, T[]>();
  const aByKey = new Map<string, T[]>();
  for (const b of before) {
    if (!usedB.has(b)) pushToMapList(bByKey, b.structuralKey, b);
  }
  for (const a of after) {
    if (!usedA.has(a)) pushToMapList(aByKey, a.structuralKey, a);
  }

  const ambiguousBefore: T[] = [];
  const ambiguousAfter: T[] = [];
  const removed: T[] = [];
  const added: T[] = [];

  for (const [key, bg] of bByKey) {
    resolveStructuralKeyGroup(key, bg, aByKey, matched, removed, ambiguousBefore, ambiguousAfter);
  }
  for (const [key, ag] of aByKey) {
    if (!bByKey.has(key)) added.push(...ag);
  }

  return { matched, ambiguousBefore, ambiguousAfter, removed, added };
}

/** Async chunked version of `matchBaselineElements` (yields every <= 40 ms). */
export async function matchBaselineElementsChunked<T extends Pick<BlinkElementState, 'liveId' | 'structuralKey' | 'textFingerprint' | 'sourceLine'>>(
  before: readonly T[],
  after: readonly T[],
  options: BlinkChunkOptions = {}
): Promise<ElementMatchResult<T>> {
  const maybeYield = createChunkYielder(options);
  const matched: MatchedElementPair<T>[] = [];
  const usedB = new Set<T>();
  const usedA = new Set<T>();

  const liveAfter = new Map<string, T[]>();
  for (const a of after) {
    await maybeYield();
    if (a.liveId) pushToMapList(liveAfter, a.liveId, a);
  }
  const liveBeforeCounts = new Map<string, number>();
  for (const b of before) {
    await maybeYield();
    if (b.liveId) liveBeforeCounts.set(b.liveId, (liveBeforeCounts.get(b.liveId) ?? 0) + 1);
  }
  for (const b of before) {
    await maybeYield();
    matchLiveBeforeItem(b, liveBeforeCounts, liveAfter, matched, usedB, usedA);
  }

  const bByKey = new Map<string, T[]>();
  const aByKey = new Map<string, T[]>();
  for (const b of before) {
    await maybeYield();
    if (!usedB.has(b)) pushToMapList(bByKey, b.structuralKey, b);
  }
  for (const a of after) {
    await maybeYield();
    if (!usedA.has(a)) pushToMapList(aByKey, a.structuralKey, a);
  }

  const ambiguousBefore: T[] = [];
  const ambiguousAfter: T[] = [];
  const removed: T[] = [];
  const added: T[] = [];

  for (const [key, bg] of bByKey) {
    await maybeYield();
    resolveStructuralKeyGroup(key, bg, aByKey, matched, removed, ambiguousBefore, ambiguousAfter);
  }
  for (const [key, ag] of aByKey) {
    await maybeYield();
    if (!bByKey.has(key)) added.push(...ag);
  }

  return { matched, ambiguousBefore, ambiguousAfter, removed, added };
}

const STATE_ATTR_EXACT = new Set(['data-state', 'open', 'checked', 'value', 'hidden']);

/** True for state attributes ignored by Kind (b) mirroring (`aria-*`, `data-state`, `open`, `checked`, `value`, `hidden`). */
export function isIgnoredStateAttribute(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('aria-') || lower.startsWith('data-luci-') || STATE_ATTR_EXACT.has(lower);
}

/** What `readInlineStyleProps` needs of a browser's CSSStyleDeclaration (this package has no DOM types). */
type InlineStyleParts = ArrayLike<string> & { cssText: string; getPropertyValue(prop: string): string };

/** The declarations of a `style` attribute, by property. A `;` inside quotes or brackets doesn't split. */
function readInlineStyleProps(style: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const decl of style.match(/(?:[^;"'(]|"[^"]*"|'[^']*'|\([^)]*\)|["'(])+/g) ?? []) {
    const colon = decl.indexOf(':');
    if (colon > 0) props.set(decl.slice(0, colon).trim(), decl.slice(colon + 1).trim());
  }
  // In a browser a shorthand counts by its parts: `background` holds a color and a position
  const parsed = (globalThis as { document?: { createElement(tag: string): { style: InlineStyleParts } } }).document?.createElement('i').style;
  if (!parsed) return props;
  parsed.cssText = style;
  const parts = new Map<string, string>();
  for (const prop of Array.from(parsed)) parts.set(prop, parsed.getPropertyValue(prop));
  // The parts of a shorthand with var() are empty, and what the browser can't read has none
  for (const [prop, value] of props) if (value.includes('var(') || !parsed.getPropertyValue(prop)) parts.set(prop, value);
  return parts;
}

/** The properties two `style` attributes don't share, or hold with another value. */
export function changedInlineStyleProps(from: string, to: string): string[] {
  const a = readInlineStyleProps(from);
  const b = readInlineStyleProps(to);
  return [...new Set([...a.keys(), ...b.keys()])].filter(prop => a.get(prop) !== b.get(prop));
}

/** The same change of inline style, leaving out properties the page animates on its own. */
function isSameInlineStyleChange(
  a: { from: string; to: string },
  b: { from: string; to: string },
  animatedProps: readonly string[] | undefined
): boolean {
  if (!animatedProps?.length) return a.from === b.from && a.to === b.to;
  const edited = (from: string, to: string) => changedInlineStyleProps(from, to).filter(prop => !animatedProps.includes(prop));
  return edited(a.from, a.to).length > 0 && edited(a.from, b.from).length === 0 && edited(a.to, b.to).length === 0;
}

/** Moving one of these changes no other computed style of the element (a color or font size can). */
const STANDALONE_ANIMATED_RE = /^(?:transform|translate|rotate|scale|opacity|filter|backdrop-filter|box-shadow|clip-path|left|top|right|bottom|inset(?:-.+)?|(?:min-|max-)?(?:width|height|inline-size|block-size)|margin(?:-.+)?|padding(?:-.+)?|background-.+|object-position|outline(?:-.+)?|stroke-dash.+)$/;
const PAINT_ONLY_ANIMATED_RE = /^(?:opacity|filter|backdrop-filter|box-shadow|clip-path|background-.+|object-position|outline(?:-.+)?|stroke-dash.+)$/;

/** The pair without what the page moves on its own, so the element's other changes are still judged. */
function withoutAnimatedProps(
  before: BlinkElementState,
  after: BlinkElementState,
  animated: readonly string[]
): [BlinkElementState, BlinkElementState] {
  const isAnimated = (prop: string) => animated.some(a => a === prop || a.startsWith(`${prop}-`) || prop.startsWith(`${a}-`));
  const without = <T>(values: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(values).filter(([prop]) => !isAnimated(prop)));
  const movesOthers = animated.some(a => !STANDALONE_ANIMATED_RE.test(a));
  const movesVariable = animated.some(a => a.startsWith('--'));
  const sameInline = changedInlineStyleProps(before.inlineStyle ?? '', after.inlineStyle ?? '').every(prop => animated.includes(prop));
  const mask = (el: BlinkElementState): BlinkElementState => ({
    ...el,
    inlineStyle: sameInline ? '' : el.inlineStyle ?? '',
    styles: movesOthers ? {} : without(el.styles),
    declared: movesVariable ? {} : without(el.declared),
    ...(el.untracedDeclared ? { untracedDeclared: movesVariable ? {} : without(el.untracedDeclared) } : {}),
    ...(animated.every(a => PAINT_ONLY_ANIMATED_RE.test(a)) ? {} : { rect: before.rect })
  });
  return [mask(before), mask(after)];
}

export interface BlinkClassifyBaseInput {
  supportedDevServer: boolean;
  reloadedDuringTurn?: boolean;
  windowResizedDuringTurn?: boolean;
  baselineLostOnReload?: boolean;
  midTurnStopped?: boolean;
  /** True when edit tracking is installed for a supported agent (false covers both "not installed" and "not supported"). */
  hooksInstalled: boolean;
  guardError?: boolean;
  unupdatedEditedFile?: string;
  missingAgentEditList?: boolean;
  editedFiles: readonly string[];
  externalEditedFiles?: readonly string[];
  commandEditedFiles?: readonly string[];
  /** Server-decided shared file result when coming from POST /blink/context (null = verified none shared). */
  sharedFileEdited?: string | null;
  singleComponentStylesheets?: readonly string[];
  /** Map from single-component stylesheet path to its sole importing source file. */
  singleComponentSheetImporters?: Readonly<Record<string, string>>;
  before: readonly BlinkElementState[];
  after: readonly BlinkElementState[];
  stylesheetRules?: {
    before: Readonly<Record<string, readonly string[]>>;
    after: Readonly<Record<string, readonly string[]>>;
  };
  coverage?: { checked: number; total: number; reason: BlinkCoverageReason };
  compareOptions?: CheckOptions;
  sharedComponentCounts?: Readonly<Record<string, number>>;
  /** Per after `structuralKey`: inline style properties that kept changing after the agent's turn ended (a timer animation). */
  animatedInlineProps?: Readonly<Record<string, readonly string[]>>;
  /** Of those elements, the ones whose class, attributes or text changed too, and only as the page changes them on its own: all of them is left out. */
  animatedMarkupKeys?: readonly string[];
  /** Side effects the person pushed back and that are undone now: their way back is what they asked for. */
  undoneChanges?: readonly { key: string; changes: readonly PushBackChange[] }[];
}

export type BlinkAnnotationInput =
  | {
      annotatedSelectors?: undefined;
      annotatedName?: string;
      annotatedBeforeIds?: readonly string[];
      annotatedAfterIds?: readonly string[];
    }
  | {
      annotatedSelectors: readonly string[];
      annotatedName: string;
      annotatedBeforeIds?: readonly string[];
      annotatedAfterIds?: readonly string[];
    };

export type BlinkClassifyInput = BlinkClassifyBaseInput & BlinkAnnotationInput;

export interface BlinkSideEffectItem {
  kind: 'rule' | 'markup';
  name: string;
  component?: string;
  selector: string;
  sourceFile?: string | null;
  editedFile?: string | null;
  reason: string;
  descendantCount: number;
  descendantMessage?: string;
  structuralKey: string;
  /** Each property that changed, for Push back. */
  changes?: PushBackChange[];
  /** What changed on the elements inside that this row only counts, for Push back. */
  inside?: PushBackInside[];
  /** Another edited file can have caused some of it too: Push back names no file. */
  fileUnsure?: boolean;
  /** Something inside was added or removed, or `inside` is full. */
  insideUnsure?: boolean;
}

export interface BlinkAskedForItem {
  name: string;
  selector: string;
  sourceFile?: string | null;
  editedFile?: string | null;
  descendantCount?: number;
  descendantMessage?: string;
  structuralKey: string;
}

export interface BlinkMovedAlongItem {
  name: string;
  selector: string;
  reason: string;
  causeName: string;
  structuralKey: string;
}

export interface BlinkNotCheckedItem {
  name: string;
  selector: string;
  structuralKey: string;
  externalFile?: string;
  sourceFile?: string | null;
  untracedFile?: string;
  reason?: string;
  /** Inner elements of this component root folded into its row (R-6). */
  descendantCount?: number;
  descendantMessage?: string;
}

export interface BlinkExternalNotCheckedGroup {
  file: string;
  count: number;
  message: string;
  items: BlinkNotCheckedItem[];
}

export interface BlinkItemMeta {
  component?: string;
  /** The element is its component's root (its parent belongs to another component), not an inner element. */
  componentRoot?: boolean;
  changeSummary?: string;
}

export interface BlinkClassificationResult {
  status: 'clean' | 'side-effects' | 'not-checked' | 'no-change' | 'missing-annotated';
  summaryLine: string | null;
  statusDetail?: string;
  coverageLine?: string;
  changesNotChecked: boolean;
  partlyChecked: boolean;
  canShowCleanLine: boolean;
  sideEffects: BlinkSideEffectItem[];
  askedFor: BlinkAskedForItem[];
  movedAlong: BlinkMovedAlongItem[];
  externalNotChecked: BlinkExternalNotCheckedGroup[];
  unattributedNotChecked: BlinkNotCheckedItem[];
  unattributedMessage?: string;
  sharedPageChanges?: BlinkNotCheckedItem[];
  sharedFile?: string;
  itemMetaByKey?: Readonly<Record<string, BlinkItemMeta>>;
}

interface MarkupSnapshotDiff {
  addedClasses: string[];
  removedClasses: string[];
  attrChanges: { name: string; from: string | undefined; to: string | undefined }[];
  inlineStyleChange: { from: string; to: string } | null;
  ownTextChange: { from: string; to: string } | null;
  hasIgnoredStateChange: boolean;
}

function diffElementMarkup(
  before: BlinkElementState,
  after: BlinkElementState
): MarkupSnapshotDiff {
  const beforeClassSet = new Set(before.classes);
  const afterClassSet = new Set(after.classes);

  const addedClasses: string[] = [];
  const removedClasses: string[] = [];
  let hasIgnoredStateChange = false;

  for (const cls of afterClassSet) {
    if (!beforeClassSet.has(cls)) {
      addedClasses.push(cls);
    }
  }
  for (const cls of beforeClassSet) {
    if (!afterClassSet.has(cls)) {
      removedClasses.push(cls);
    }
  }

  const attrNames = new Set([...Object.keys(before.attributes), ...Object.keys(after.attributes)]);
  const attrChanges: { name: string; from: string | undefined; to: string | undefined }[] = [];
  for (const name of attrNames) {
    const from = before.attributes[name];
    const to = after.attributes[name];
    if (from === to) continue;
    if (isIgnoredStateAttribute(name)) {
      hasIgnoredStateChange = true;
      continue;
    }
    attrChanges.push({ name, from, to });
  }

  let inlineStyleChange: { from: string; to: string } | null = null;
  if (before.hasRuntimeStyleMutation || after.hasRuntimeStyleMutation) {
    if ((before.inlineStyle ?? '') !== (after.inlineStyle ?? '')) hasIgnoredStateChange = true;
  } else if ((before.inlineStyle ?? '') !== (after.inlineStyle ?? '')) {
    inlineStyleChange = { from: before.inlineStyle ?? '', to: after.inlineStyle ?? '' };
  }

  const ownTextChange = before.ownText !== after.ownText
    ? { from: before.ownText, to: after.ownText }
    : null;

  return { addedClasses, removedClasses, attrChanges, inlineStyleChange, ownTextChange, hasIgnoredStateChange };
}

function emptyNotCheckedResult(
  summaryLine: string,
  coverageLine: string | undefined,
  partlyChecked: boolean,
  statusDetail?: string
): BlinkClassificationResult {
  return {
    status: 'not-checked',
    summaryLine,
    ...(statusDetail ? { statusDetail } : {}),
    ...(coverageLine ? { coverageLine } : {}),
    changesNotChecked: true,
    partlyChecked,
    canShowCleanLine: false,
    sideEffects: [],
    askedFor: [],
    movedAlong: [],
    externalNotChecked: [],
    unattributedNotChecked: [],
    sharedPageChanges: []
  };
}

interface UntracedDiffEntry {
  prop: string;
  bRule?: BlinkRuleMatch;
  aRule?: BlinkRuleMatch;
  unreadableChanged: boolean;
}

interface MatchedPairDiff {
  declaredChangedProps: string[];
  unreadableProps: string[];
  untracedDiffs: UntracedDiffEntry[];
  visualDiffProps: string[];
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  moved: boolean;
  resized: boolean;
  markup: MarkupSnapshotDiff;
  hasVisibleChange: boolean;
  hasAnyChange: boolean;
}

function computeMatchedPairDiff(
  before: BlinkElementState,
  after: BlinkElementState,
  compareOptions?: CheckOptions
): MatchedPairDiff {
  // Declared properties diff (size/position/transform/translate/padding-* + custom properties --*)
  const declaredKeys = new Set([...Object.keys(before.declared), ...Object.keys(after.declared)]);
  const beforeDeclVals: Record<string, string> = {};
  const afterDeclVals: Record<string, string> = {};
  const customProps: string[] = [];
  const unreadableProps: string[] = [];
  const regularDeclaredKeys: string[] = [];

  for (const prop of declaredKeys) {
    const bProp = before.declared[prop];
    const aProp = after.declared[prop];
    if (bProp?.unreadable || aProp?.unreadable) {
      unreadableProps.push(prop);
      continue;
    }
    if (prop.startsWith('--')) {
      customProps.push(prop);
    } else {
      regularDeclaredKeys.push(prop);
      beforeDeclVals[prop] = bProp?.value ?? 'no declaration';
      afterDeclVals[prop] = aProp?.value ?? 'no declaration';
    }
  }

  const rawDeclaredChangedProps = regularDeclaredKeys.length
    ? compareStyleMaps(beforeDeclVals, afterDeclVals, { ...compareOptions, properties: regularDeclaredKeys }).map(d => d.property)
    : [];
  const visualDiffProps = compareStyleMaps(before.styles, after.styles, compareOptions).map(d => d.property);
  const visualDiffSet = new Set(visualDiffProps);
  // For traced visual properties, only count a declared diff when the computed visual value actually changed
  const declaredChangedProps = rawDeclaredChangedProps.filter(prop => {
    if (!BLINK_VISUAL_PROP_SET.has(prop)) return true;
    if (visualDiffSet.has(prop)) return true;
    if (prop === 'gap' && (visualDiffSet.has('row-gap') || visualDiffSet.has('column-gap'))) return true;
    return false;
  });
  // Note: compareStyleMaps may expand 'gap' into 'row-gap'/'column-gap'; preserve custom props
  for (const cp of customProps) {
    const bv = (before.declared[cp]?.value ?? 'no declaration').trim().replace(/\s+/g, ' ');
    const av = (after.declared[cp]?.value ?? 'no declaration').trim().replace(/\s+/g, ' ');
    if (bv !== av) declaredChangedProps.push(cp);
  }

  const dx = after.rect.left - before.rect.left;
  const dy = after.rect.top - before.rect.top;
  const dw = after.rect.width - before.rect.width;
  const dh = after.rect.height - before.rect.height;
  const moved = Math.abs(dx) >= 1 || Math.abs(dy) >= 1;
  const resized = Math.abs(dw) >= 1 || Math.abs(dh) >= 1;

  const markup = diffElementMarkup(before, after);
  const hasMarkupChange =
    markup.addedClasses.length > 0
    || markup.removedClasses.length > 0
    || markup.attrChanges.length > 0
    || markup.inlineStyleChange !== null
    || markup.ownTextChange !== null;

  const untracedDiffs: UntracedDiffEntry[] = [];
  const beforeUntraced = before.untracedDeclared;
  const afterUntraced = after.untracedDeclared;
  if (beforeUntraced || afterUntraced) {
    const untracedKeys = new Set([
      ...Object.keys(beforeUntraced ?? {}),
      ...Object.keys(afterUntraced ?? {})
    ]);
    for (const prop of untracedKeys) {
      if (isUntracedKeyIgnored(prop)) continue;
      const bDecl = beforeUntraced?.[prop];
      const aDecl = afterUntraced?.[prop];
      const bUnreadable = Boolean(bDecl?.unreadable);
      const aUnreadable = Boolean(aDecl?.unreadable);
      if (bUnreadable || aUnreadable) {
        if (bUnreadable !== aUnreadable) {
          untracedDiffs.push({
            prop,
            ...(bDecl?.rule ? { bRule: bDecl.rule } : {}),
            ...(aDecl?.rule ? { aRule: aDecl.rule } : {}),
            unreadableChanged: true
          });
        }
        continue;
      }
      const bv = (bDecl?.value ?? '').trim().replace(/\s+/g, ' ');
      const av = (aDecl?.value ?? '').trim().replace(/\s+/g, ' ');
      // An `initial` with nothing on the other side changes nothing, unless it stops an inherited value
      if (
        (!bDecl && av.toLowerCase() === 'initial' && !aDecl?.differsFromParent)
        || (!aDecl && bv.toLowerCase() === 'initial' && !bDecl?.differsFromParent)
      ) {
        continue;
      }
      if (bv !== av) {
        untracedDiffs.push({
          prop,
          ...(bDecl?.rule ? { bRule: bDecl.rule } : {}),
          ...(aDecl?.rule ? { aRule: aDecl.rule } : {}),
          unreadableChanged: false
        });
      }
    }
  }

  const hasVisibleChange =
    declaredChangedProps.length > 0
    || visualDiffProps.length > 0
    || untracedDiffs.length > 0
    || moved
    || resized
    || markup.ownTextChange !== null
    || hasMarkupChange;
  const hasAnyChange = hasVisibleChange || markup.hasIgnoredStateChange;

  return {
    declaredChangedProps,
    unreadableProps,
    untracedDiffs,
    visualDiffProps,
    dx,
    dy,
    dw,
    dh,
    moved,
    resized,
    markup,
    hasVisibleChange,
    hasAnyChange
  };
}

function normalizeElementPaths(el: BlinkElementState): {
  sourceFile: string | null;
  ownerFiles: string[];
  componentStylesheets: string[];
} {
  return {
    sourceFile: el.sourceFile ? normalizeProjectPath(el.sourceFile) : null,
    ownerFiles: el.ownerFiles.map(normalizeProjectPath).filter(Boolean),
    componentStylesheets: (el.componentStylesheets ?? []).map(normalizeProjectPath).filter(Boolean)
  };
}

function buildAncestorLookup(elements: readonly BlinkElementState[]): (el: BlinkElementState) => BlinkElementState[] {
  const byKey = new Map<string, BlinkElementState>();
  for (const el of elements) byKey.set(el.structuralKey, el);
  const cache = new WeakMap<BlinkElementState, BlinkElementState[]>();
  return (el: BlinkElementState): BlinkElementState[] => {
    const cached = cache.get(el);
    if (cached) return cached;
    const out: BlinkElementState[] = [];
    const seen = new Set<string>([el.structuralKey]);
    let curKey = el.parentKey;
    while (curKey && !seen.has(curKey)) {
      seen.add(curKey);
      const parent = byKey.get(curKey);
      if (!parent) break;
      out.push(parent);
      curKey = parent.parentKey;
    }
    cache.set(el, out);
    return out;
  };
}

function formatMovedDirection(dx: number, dy: number): string {
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  const dirs: string[] = [];
  if (ry > 0) dirs.push(`${ry}px down`);
  else if (ry < 0) dirs.push(`${Math.abs(ry)}px up`);
  if (rx > 0) dirs.push(`${rx}px right`);
  else if (rx < 0) dirs.push(`${Math.abs(rx)}px left`);
  return dirs.join(', ');
}

type RuleDiffVerdict = 'changed' | 'unchanged' | 'unreadable';

function normalizeSheetRulesMap(
  raw?: Readonly<Record<string, readonly string[]>>
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    const norm = normalizeProjectPath(k);
    if (norm) out.set(norm, v);
  }
  return out;
}

function isRuleAddedOrChanged(
  rule: BlinkRuleMatch,
  beforeSheetRules: ReadonlyMap<string, readonly string[]>,
  afterSheetRules: ReadonlyMap<string, readonly string[]>
): RuleDiffVerdict {
  const sheet = normalizeProjectPath(rule.sheetFile);
  const beforeList = beforeSheetRules.get(sheet);
  const afterList = afterSheetRules.get(sheet);
  if (!beforeList || !afterList) return 'unreadable';
  return !beforeList.includes(rule.ruleText) ? 'changed' : 'unchanged';
}

function isRuleRemovedOrChanged(
  rule: BlinkRuleMatch,
  beforeSheetRules: ReadonlyMap<string, readonly string[]>,
  afterSheetRules: ReadonlyMap<string, readonly string[]>
): RuleDiffVerdict {
  const sheet = normalizeProjectPath(rule.sheetFile);
  const beforeList = beforeSheetRules.get(sheet);
  const afterList = afterSheetRules.get(sheet);
  if (!beforeList || !afterList) return 'unreadable';
  return !afterList.includes(rule.ruleText) ? 'changed' : 'unchanged';
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const out: string[] = [];
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && selectorList[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    if (ch === ',' && paren === 0 && bracket === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function subjectCompoundSelector(complexSelector: string): string {
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  let lastCombinatorEnd = 0;
  for (let i = 0; i < complexSelector.length; i++) {
    const ch = complexSelector[i]!;
    if (quote) {
      if (ch === quote && complexSelector[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (paren === 0 && bracket === 0 && (ch === ' ' || ch === '\t' || ch === '>' || ch === '+' || ch === '~')) {
      lastCombinatorEnd = i + 1;
    }
  }
  return complexSelector.slice(lastCombinatorEnd).trim();
}

function isRootOrBodyCompound(compound: string): boolean {
  if (/^(?:html|body)(?=$|[.#:\[])/i.test(compound)) return true;
  const withoutBrackets = compound.replace(/\[[^\]]*\]/g, '');
  if (/(?:^|[^a-zA-Z0-9_-]):root(?=$|[.#:\s>+~])/i.test(withoutBrackets)) return true;
  const fnMatch = /^:(?:is|where)\((.+)\)$/i.exec(compound);
  if (fnMatch) {
    return splitTopLevelSelectors(fnMatch[1]!).some(part => isRootOrBodyCompound(subjectCompoundSelector(part)));
  }
  return false;
}

/** True when a normalized CSS rule text targets `html`, `body`, or `:root` as its subject. */
function isRootOrBodyRuleText(ruleText: string): boolean {
  const braceIdx = ruleText.indexOf('{');
  if (braceIdx <= 0) return false;
  let header = ruleText.slice(0, braceIdx).trim();
  if (header.startsWith('@layer ') || header.startsWith('@container ')) {
    const pipeIdx = header.indexOf(' | ');
    if (pipeIdx !== -1) header = header.slice(pipeIdx + 3).trim();
  }
  if (!header || header.startsWith('@')) return false;
  return splitTopLevelSelectors(header).some(part => isRootOrBodyCompound(subjectCompoundSelector(part)));
}

const noVisibleChangeLine = (input: Pick<BlinkClassifyInput, 'editedFiles' | 'externalEditedFiles'>): string =>
  input.editedFiles.length > 0 || input.externalEditedFiles?.length ? BLINK_TEXT.noVisibleEdit : BLINK_TEXT.noVisibleChange;

function hasEditedRootOrBodyRuleChange(
  editedSet: ReadonlySet<string>,
  beforeSheetRules: ReadonlyMap<string, readonly string[]>,
  afterSheetRules: ReadonlyMap<string, readonly string[]>
): boolean {
  for (const sheet of editedSet) {
    const beforeList = beforeSheetRules.get(sheet) ?? [];
    const afterList = afterSheetRules.get(sheet) ?? [];
    const beforeSet = new Set(beforeList);
    const afterSet = new Set(afterList);
    for (const ruleText of afterList) {
      if (!beforeSet.has(ruleText) && isRootOrBodyRuleText(ruleText)) return true;
    }
    for (const ruleText of beforeList) {
      if (!afterSet.has(ruleText) && isRootOrBodyRuleText(ruleText)) return true;
    }
  }
  return false;
}

type NormalizedElementPaths = ReturnType<typeof normalizeElementPaths>;

function toSharedNotCheckedItem(el: BlinkElementState): BlinkNotCheckedItem {
  const sourceFile = el.sourceFile ? normalizeProjectPath(el.sourceFile) : null;
  return {
    name: el.name,
    selector: el.selector,
    structuralKey: el.structuralKey,
    ...(sourceFile ? { sourceFile } : {})
  };
}

function finalizeSharedFileClassification(
  input: BlinkClassifyInput,
  setup: ClassifySetup,
  sharedFileHit: string,
  sharedMatch: ElementMatchResult<BlinkElementState>,
  collected: { item: BlinkNotCheckedItem; domOrder: number }[]
): BlinkClassificationResult {
  const { coverageLine, partlyChecked } = setup;
  for (const el of sharedMatch.added) {
    if (!el.animatedQuiet) collected.push({ item: toSharedNotCheckedItem(el), domOrder: el.domOrder });
  }
  for (const el of sharedMatch.removed) {
    if (!el.animatedQuiet) collected.push({ item: toSharedNotCheckedItem(el), domOrder: el.domOrder });
  }
  for (const el of sharedMatch.ambiguousAfter) {
    if (!el.animatedQuiet) collected.push({ item: toSharedNotCheckedItem(el), domOrder: el.domOrder });
  }
  for (const el of sharedMatch.ambiguousBefore) {
    if (!el.animatedQuiet && !sharedMatch.ambiguousAfter.some(a => a.structuralKey === el.structuralKey)) {
      collected.push({ item: toSharedNotCheckedItem(el), domOrder: el.domOrder });
    }
  }
  if (
    input.before.length > 0
    && collected.length === 0
    && sharedMatch.added.length === 0
    && sharedMatch.removed.length === 0
    && sharedMatch.ambiguousBefore.length === 0
    && sharedMatch.ambiguousAfter.length === 0
  ) {
    const beforeSheetRules = normalizeSheetRulesMap(input.stylesheetRules?.before);
    const afterSheetRules = normalizeSheetRulesMap(input.stylesheetRules?.after);
    const allSheets = new Set<string>([...beforeSheetRules.keys(), ...afterSheetRules.keys()]);
    if (!hasEditedRootOrBodyRuleChange(allSheets, beforeSheetRules, afterSheetRules)) {
      return {
        status: 'no-change',
        summaryLine: noVisibleChangeLine(input),
        ...(coverageLine ? { coverageLine } : {}),
        changesNotChecked: false,
        partlyChecked,
        canShowCleanLine: false,
        sideEffects: [],
        askedFor: [],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: [],
        sharedPageChanges: []
      };
    }
  }
  collected.sort((a, b) => a.domOrder - b.domOrder);
  return {
    ...emptyNotCheckedResult(BLINK_TEXT.sharedFileEdited(sharedFileHit), coverageLine, partlyChecked),
    sharedPageChanges: collected.map(c => c.item),
    sharedFile: sharedFileHit
  };
}

interface ClassifySetup {
  earlyResult?: BlinkClassificationResult;
  sharedFileHit: string | null;
  coverageLine: string | undefined;
  partlyChecked: boolean;
  editedFiles: string[];
  externalFiles: string[];
  editedSet: Set<string>;
  externalSet: Set<string>;
  hasAnnotation: boolean;
  annotatedSelectors: Set<string>;
  ownSheetsFor: (paths: { sourceFile: string | null; componentStylesheets: string[] }) => string[];
  ownerChainSheetsFor: (paths: { sourceFile: string | null; ownerFiles: string[]; componentStylesheets: string[] }) => string[];
  getNormalizedPaths: (el: BlinkElementState) => NormalizedElementPaths;
}

function prepareClassifySetup(input: BlinkClassifyInput): ClassifySetup {
  const coverageLine = input.coverage && input.coverage.checked < input.coverage.total
    ? BLINK_TEXT.coverageLine(input.coverage.checked, input.coverage.total, input.coverage.reason)
    : undefined;
  const partlyChecked = Boolean(input.coverage && input.coverage.checked < input.coverage.total);

  const empty: Omit<ClassifySetup, 'earlyResult'> = {
    sharedFileHit: null,
    coverageLine,
    partlyChecked,
    editedFiles: [],
    externalFiles: [],
    editedSet: new Set(),
    externalSet: new Set(),
    hasAnnotation: false,
    annotatedSelectors: new Set(),
    ownSheetsFor: () => [],
    ownerChainSheetsFor: () => [],
    getNormalizedPaths: normalizeElementPaths
  };

  // 1. Gate checks (priority order from plan §3.2 & §5.1)
  if (!input.supportedDevServer) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.unsupportedDevServer, coverageLine, partlyChecked) };
  }
  if (input.reloadedDuringTurn) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.pageReloadedDuringTurn, coverageLine, partlyChecked) };
  }
  if (input.windowResizedDuringTurn) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.windowResizedDuringTurn, coverageLine, partlyChecked) };
  }
  if (input.baselineLostOnReload) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.pageReloaded, coverageLine, partlyChecked) };
  }
  if (input.guardError) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.guardError, coverageLine, partlyChecked) };
  }
  if (input.unupdatedEditedFile) {
    const file = normalizeProjectPath(input.unupdatedEditedFile) || input.unupdatedEditedFile;
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.editedPageDidNotUpdate(file), coverageLine, partlyChecked) };
  }
  if (input.midTurnStopped) {
    return { ...empty, earlyResult: emptyNotCheckedResult(BLINK_TEXT.midTurnStopped, coverageLine, partlyChecked) };
  }

  // No edit tracking wins over the shared-file check (4 Dec check answers)
  if (!input.hooksInstalled) {
    return {
      ...empty,
      earlyResult: emptyNotCheckedResult(BLINK_TEXT.hooksMissingLead, coverageLine, partlyChecked, BLINK_TEXT.hooksMissingHint)
    };
  }

  const editedFiles = input.editedFiles.map(normalizeProjectPath).filter(Boolean);
  const externalFiles = (input.externalEditedFiles ?? []).map(normalizeProjectPath).filter(Boolean);
  const editedSet = new Set(editedFiles);
  const externalSet = new Set(externalFiles);
  const singleSheets = new Set((input.singleComponentStylesheets ?? []).map(normalizeProjectPath).filter(Boolean));
  const hasSheetImporters = input.singleComponentSheetImporters !== undefined;
  const sheetsByImporter = new Map<string, string[]>();
  if (input.singleComponentSheetImporters) {
    for (const [rawSheet, rawImporter] of Object.entries(input.singleComponentSheetImporters)) {
      const sheet = normalizeProjectPath(rawSheet);
      const importer = normalizeProjectPath(rawImporter);
      if (!sheet || !importer) continue;
      if (singleSheets.size > 0 && !singleSheets.has(sheet)) continue;
      const list = sheetsByImporter.get(importer) ?? [];
      list.push(sheet);
      sheetsByImporter.set(importer, list);
    }
  }
  const ownSheetsFor = (paths: { sourceFile: string | null; componentStylesheets: string[] }): string[] => {
    if (!hasSheetImporters) return paths.componentStylesheets;
    return paths.sourceFile ? [...(sheetsByImporter.get(paths.sourceFile) ?? [])] : [];
  };
  const ownerChainSheetsFor = (paths: { sourceFile: string | null; ownerFiles: string[]; componentStylesheets: string[] }): string[] => {
    if (!hasSheetImporters) return paths.componentStylesheets;
    const out = new Set<string>();
    if (paths.sourceFile) {
      for (const s of sheetsByImporter.get(paths.sourceFile) ?? []) out.add(s);
    }
    for (const f of paths.ownerFiles) {
      for (const s of sheetsByImporter.get(f) ?? []) out.add(s);
    }
    return [...out];
  };
  const pathCache = new WeakMap<BlinkElementState, NormalizedElementPaths>();
  const getNormalizedPaths = (el: BlinkElementState): NormalizedElementPaths => {
    let cached = pathCache.get(el);
    if (!cached) {
      cached = normalizeElementPaths(el);
      pathCache.set(el, cached);
    }
    return cached;
  };
  const annotatedSelectors = new Set(input.annotatedSelectors ?? []);
  const hasAnnotation = annotatedSelectors.size > 0;

  let sharedFileHit: string | null = null;
  if (input.sharedFileEdited !== undefined) {
    if (input.sharedFileEdited) {
      sharedFileHit = normalizeProjectPath(input.sharedFileEdited);
    }
  } else {
    const trackedOwnerFiles = new Set<string>();
    const addTrackedOwners = (els: readonly BlinkElementState[]) => {
      for (const el of els) {
        for (const f of el.ownerFiles) {
          const norm = normalizeProjectPath(f);
          if (norm) trackedOwnerFiles.add(norm);
        }
      }
    };
    addTrackedOwners(input.before);
    addTrackedOwners(input.after);
    for (const file of [...editedFiles, ...externalFiles]) {
      if (isSharedFile(file, { trackedOwnerFiles, singleComponentStylesheets: singleSheets })) {
        sharedFileHit = file;
        break;
      }
    }
  }

  if (!sharedFileHit && input.missingAgentEditList && !hasAnnotation) {
    return {
      ...empty,
      earlyResult: emptyNotCheckedResult(BLINK_TEXT.missingEditList, coverageLine, partlyChecked)
    };
  }

  return {
    sharedFileHit,
    coverageLine,
    partlyChecked,
    editedFiles,
    externalFiles,
    editedSet,
    externalSet,
    hasAnnotation,
    annotatedSelectors,
    ownSheetsFor,
    ownerChainSheetsFor,
    getNormalizedPaths
  };
}

interface AnalyzedPair {
  before: BlinkElementState;
  after: BlinkElementState;
  remounted: boolean;
  askedFor: boolean;
  insideAnnotated: boolean;
  declaredChangedProps: string[];
  unreadableProps: string[];
  untracedDiffs: UntracedDiffEntry[];
  visualDiffProps: string[];
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  moved: boolean;
  resized: boolean;
  markup: MarkupSnapshotDiff;
  hasVisibleChange: boolean;
  hasAnyChange: boolean;
  animatedQuiet: boolean;
  /** Its class, attributes or text change by themselves too, so the whole element is left out. */
  movesMore?: boolean;
}

interface MirrorSignature {
  addedClasses: Set<string>;
  removedClasses: Set<string>;
  attrTransitions: { name: string; from: string | undefined; to: string | undefined }[];
  inlineStyleTransitions: { from: string; to: string }[];
  ownTextTransitions: { from: string; to: string }[];
}

function createClassifyRuntime(
  input: BlinkClassifyInput,
  setup: ClassifySetup,
  matchRes: ElementMatchResult<BlinkElementState>
) {
  const beforeSheetRules = normalizeSheetRulesMap(input.stylesheetRules?.before);
  const afterSheetRules = normalizeSheetRulesMap(input.stylesheetRules?.after);
  const afterAncestors = buildAncestorLookup(input.after);
  const beforeAncestors = buildAncestorLookup(input.before);
  const {
    coverageLine,
    partlyChecked,
    externalFiles,
    editedFiles,
    editedSet,
    externalSet,
    hasAnnotation,
    annotatedSelectors,
    ownSheetsFor,
    ownerChainSheetsFor,
    getNormalizedPaths
  } = setup;

  const directAnnotatedBeforeEls = new Set<BlinkElementState>();
  const directAnnotatedAfterEls = new Set<BlinkElementState>();

  if (input.annotatedBeforeIds !== undefined) {
    const beforeIdSet = new Set(input.annotatedBeforeIds);
    for (const el of input.before) {
      if ((el.liveId && beforeIdSet.has(el.liveId)) || beforeIdSet.has(el.structuralKey)) {
        directAnnotatedBeforeEls.add(el);
      }
    }
  } else if (hasAnnotation) {
    for (const el of input.before) {
      if (annotatedSelectors.has(el.selector)) {
        directAnnotatedBeforeEls.add(el);
      }
    }
  }

  if (input.annotatedAfterIds !== undefined) {
    const afterIdSet = new Set(input.annotatedAfterIds);
    for (const el of input.after) {
      if ((el.liveId && afterIdSet.has(el.liveId)) || afterIdSet.has(el.structuralKey)) {
        directAnnotatedAfterEls.add(el);
      }
    }
  } else if (hasAnnotation) {
    for (const el of input.after) {
      if (annotatedSelectors.has(el.selector)) {
        directAnnotatedAfterEls.add(el);
      }
    }
  }

  if (hasAnnotation) {
    for (const pair of matchRes.matched) {
      if (directAnnotatedBeforeEls.has(pair.before) || directAnnotatedAfterEls.has(pair.after)) {
        directAnnotatedBeforeEls.add(pair.before);
        directAnnotatedAfterEls.add(pair.after);
      }
    }
  }

  const directAnnotatedAfter = new Set<string>();
  const directAnnotatedBefore = new Set<string>();
  const annotatedOwnFiles = new Set<string>();
  const annotatedSourceFiles = new Set<string>();
  const annotatedComponentNames = new Set<string>();

  for (const el of directAnnotatedAfterEls) {
    directAnnotatedAfter.add(el.structuralKey);
    const paths = getNormalizedPaths(el);
    if (paths.sourceFile) {
      annotatedOwnFiles.add(paths.sourceFile);
      annotatedSourceFiles.add(paths.sourceFile);
    }
    for (const s of ownSheetsFor(paths)) annotatedOwnFiles.add(s);
    if (el.component) annotatedComponentNames.add(el.component);
  }
  for (const el of directAnnotatedBeforeEls) {
    directAnnotatedBefore.add(el.structuralKey);
    const paths = getNormalizedPaths(el);
    if (paths.sourceFile) {
      annotatedOwnFiles.add(paths.sourceFile);
      annotatedSourceFiles.add(paths.sourceFile);
    }
    for (const s of ownSheetsFor(paths)) annotatedOwnFiles.add(s);
    if (el.component) annotatedComponentNames.add(el.component);
  }

  const otherEditedFiles = new Set(editedFiles.filter(f => !annotatedOwnFiles.has(f)));

  const isInsideAnnotatedAfter = (el: BlinkElementState): boolean =>
    directAnnotatedAfter.has(el.structuralKey)
    || afterAncestors(el).some(a => directAnnotatedAfter.has(a.structuralKey));

  const isInsideAnnotatedBefore = (el: BlinkElementState): boolean =>
    directAnnotatedBefore.has(el.structuralKey)
    || beforeAncestors(el).some(a => directAnnotatedBefore.has(a.structuralKey));

  const isAskedForElement = (el: BlinkElementState, isBefore = false): boolean => {
    const paths = getNormalizedPaths(el);
    if (!hasAnnotation) {
      return paths.ownerFiles.some(f => editedSet.has(f))
        || ownerChainSheetsFor(paths).some(f => editedSet.has(f));
    }
    const insideAnnotated = isBefore ? isInsideAnnotatedBefore(el) : isInsideAnnotatedAfter(el);
    if (insideAnnotated) return true;
    if (paths.sourceFile && annotatedSourceFiles.has(paths.sourceFile)) return false;
    if (otherEditedFiles.size > 0) {
      return paths.ownerFiles.some(f => otherEditedFiles.has(f))
        || ownerChainSheetsFor(paths).some(f => otherEditedFiles.has(f));
    }
    return false;
  };

  // D-5: the root of the component a note sits in (the noted element's outermost ancestor in the same
  // component). It counts as Asked for when its change comes from that component's own stylesheet.
  const notedComponentRootKeys = new Set<string>();
  for (const el of directAnnotatedAfterEls) {
    if (!el.component) continue;
    let root = el;
    for (const anc of afterAncestors(el)) {
      if (anc.component !== el.component) break;
      root = anc;
    }
    if (root !== el && !isInsideAnnotatedAfter(root)) notedComponentRootKeys.add(root.structuralKey);
  }

  const isChangedByOwnEditedSheet = (item: AnalyzedPair): boolean => {
    const ownEdited = new Set(ownSheetsFor(getNormalizedPaths(item.after)).filter(s => editedSet.has(s)));
    if (ownEdited.size === 0) return false;
    const rule = findKindARule(item);
    if (rule && ownEdited.has(rule.sheetFile)) return true;
    for (const diff of item.untracedDiffs) {
      if (diff.aRule && ownEdited.has(normalizeProjectPath(diff.aRule.sheetFile))) return true;
      if (diff.bRule && ownEdited.has(normalizeProjectPath(diff.bRule.sheetFile))) return true;
    }
    const touched = changedEditedMatchedSheet(item);
    return touched !== null && ownEdited.has(touched);
  };

  const analyzed: AnalyzedPair[] = [];
  const analyzePairItem = (pair: MatchedElementPair<BlinkElementState>) => {
    const { before, after, remounted } = pair;
    const movesMore = Boolean(input.animatedMarkupKeys?.includes(after.structuralKey));
    const animatedProps = movesMore ? undefined : input.animatedInlineProps?.[after.structuralKey];
    // Knowing which properties move says more than that the element moves
    const animatedQuiet = movesMore || Boolean((before.animatedQuiet || after.animatedQuiet) && !animatedProps?.length);
    const [from, to] = animatedProps?.length ? withoutAnimatedProps(before, after, animatedProps) : [before, after];
    const diff = computeMatchedPairDiff(from, to, input.compareOptions);
    const item: AnalyzedPair = {
      before: from === before ? before : { ...before, styles: from.styles, declared: from.declared },
      after: to === after ? after : { ...after, styles: to.styles, declared: to.declared },
      remounted,
      askedFor: isAskedForElement(after),
      insideAnnotated: isInsideAnnotatedAfter(after),
      ...diff,
      animatedQuiet,
      movesMore
    };
    if (!item.askedFor && notedComponentRootKeys.has(after.structuralKey) && isChangedByOwnEditedSheet(item)) {
      item.askedFor = true;
    }
    analyzed.push(item);
  };

  const mirrorsByFile = new Map<string, MirrorSignature>();
  const ensureMirror = (file: string): MirrorSignature => {
    let sig = mirrorsByFile.get(file);
    if (!sig) {
      sig = { addedClasses: new Set(), removedClasses: new Set(), attrTransitions: [], inlineStyleTransitions: [], ownTextTransitions: [] };
      mirrorsByFile.set(file, sig);
    }
    return sig;
  };
  const collectMirrors = () => {
    if (!hasAnnotation) return;
    for (const item of analyzed) {
      if (!item.insideAnnotated) continue;
      const src = getNormalizedPaths(item.after).sourceFile;
      if (!src || !editedSet.has(src)) continue;
      const sig = ensureMirror(src);
      for (const c of item.markup.addedClasses) sig.addedClasses.add(c);
      for (const c of item.markup.removedClasses) sig.removedClasses.add(c);
      for (const a of item.markup.attrChanges) sig.attrTransitions.push(a);
      if (item.markup.inlineStyleChange) sig.inlineStyleTransitions.push(item.markup.inlineStyleChange);
      if (item.markup.ownTextChange) sig.ownTextTransitions.push(item.markup.ownTextChange);
    }
  };

  const askedFor: BlinkAskedForItem[] = [];
  const askedForByKey = new Map<string, { item: BlinkAskedForItem; el: BlinkElementState }>();
  const sideEffects: BlinkSideEffectItem[] = [];
  const sideEffectByKey = new Map<string, BlinkSideEffectItem>();
  const askedForPairs: AnalyzedPair[] = [];
  const movedAlong: BlinkMovedAlongItem[] = [];
  const unattributedNotChecked: BlinkNotCheckedItem[] = [];
  /** Not-checked rows of component roots: inner elements of the same component fold into them (R-6). */
  const notCheckedRootByKey = new Map<string, { item: BlinkNotCheckedItem; el: BlinkElementState }>();
  const remaining: AnalyzedPair[] = [];
  const itemMetaByKey: Record<string, BlinkItemMeta> = {};

  const isComponentRoot = (el: BlinkElementState, isBefore = false): boolean => {
    if (!el.component) return false;
    const parent = (isBefore ? beforeAncestors(el) : afterAncestors(el))[0];
    return !parent || parent.component !== el.component;
  };

  const pushNotChecked = (item: BlinkNotCheckedItem, el: BlinkElementState, isBefore = false) => {
    unattributedNotChecked.push(item);
    if (isComponentRoot(el, isBefore)) notCheckedRootByKey.set(el.structuralKey, { item, el });
  };

  const countFolded = (target: { descendantCount?: number; descendantMessage?: string }) => {
    const nextCount = (target.descendantCount ?? 0) + 1;
    target.descendantCount = nextCount;
    target.descendantMessage = BLINK_TEXT.descendantsChanged(nextCount);
  };

  /** Fold an inner element into the not-checked row of its component root (R-6); true when it folded. */
  const foldIntoNotCheckedRoot = (el: BlinkElementState, isBefore: boolean): boolean => {
    const ancestors = isBefore ? beforeAncestors(el) : afterAncestors(el);
    const rootAnc = ancestors.find(a => notCheckedRootByKey.has(a.structuralKey));
    if (!rootAnc) return false;
    const root = notCheckedRootByKey.get(rootAnc.structuralKey)!;
    // R-9: only elements written in the root's own component file fold; another file's element keeps its own row.
    // R-8: a noted element folds too (under Asked for it keeps its own row, R-1).
    if (isFromOtherComponentFile(el, root.el)) return false;
    countFolded(root.item);
    return true;
  };

  const readPairStyleChanges = (item: AnalyzedPair) => {
    const changes: Record<string, { before: string; after: string }> = {};
    const beforeVals: Record<string, string> = {};
    const afterVals: Record<string, string> = {};
    const readVal = (prop: string): { before: string; after: string } => {
      const bv = item.before.declared[prop]?.value ?? item.before.styles[prop] ?? '';
      const av = item.after.declared[prop]?.value ?? item.after.styles[prop] ?? '';
      if (bv) beforeVals[prop] = bv;
      if (av) afterVals[prop] = av;
      return { before: bv, after: av };
    };
    for (const prop of Object.keys(item.before.declared)) readVal(prop);
    for (const prop of Object.keys(item.after.declared)) readVal(prop);
    for (const prop of Object.keys(item.before.styles)) readVal(prop);
    for (const prop of Object.keys(item.after.styles)) readVal(prop);

    for (const prop of item.declaredChangedProps) {
      const pair = readVal(prop);
      if (pair.before !== pair.after) changes[prop] = pair;
    }
    for (const prop of item.visualDiffProps) {
      if (changes[prop]) continue;
      const pair = readVal(prop);
      if (pair.before !== pair.after) changes[prop] = pair;
    }
    for (const u of item.untracedDiffs) {
      const bv = item.before.untracedDeclared?.[u.prop]?.value ?? '';
      const av = item.after.untracedDeclared?.[u.prop]?.value ?? '';
      if (bv !== av) changes[u.prop] = { before: bv || 'none', after: av || 'none' };
    }
    return { changes, beforeVals, afterVals };
  };

  const pushBackChangesOf = (item: AnalyzedPair): PushBackChange[] => {
    const text = item.markup.ownTextChange;
    const untraced = new Set(item.untracedDiffs.map(u => u.prop));
    // The row says "none" for an untraced property nothing sets; the note keeps it empty, as it reads on the page
    const value = (el: BlinkElementState, property: string, shown: string) => (untraced.has(property) ? el.untracedDeclared?.[property]?.value ?? '' : shown);
    const out: PushBackChange[] = Object.entries(readPairStyleChanges(item).changes)
      .map(([property, { before, after }]) => ({ kind: 'style', property, from: value(item.before, property, before), to: value(item.after, property, after) }));
    if (text) out.push({ kind: 'text', property: 'text', from: text.from, to: text.to });
    for (const a of item.markup.attrChanges) out.push({ kind: 'attribute', property: a.name, from: a.from ?? '', to: a.to ?? '' });
    // A class counts itself only when no style shows what it does: the style can come back in another way
    if (!out.some(c => c.kind === 'style') && item.markup.addedClasses.length + item.markup.removedClasses.length > 0) {
      out.push({ kind: 'class', property: 'class', from: [...item.before.classes].sort().join(' '), to: [...item.after.classes].sort().join(' ') });
    }
    return out;
  };

  const buildPairChangeSummary = (item: AnalyzedPair): string | undefined => {
    const { changes, beforeVals, afterVals } = readPairStyleChanges(item);
    const formatted = formatBlinkStyleChanges(changes, beforeVals, afterVals);
    if (formatted) return formatted;
    if (item.markup.ownTextChange) {
      return `text "${item.markup.ownTextChange.from}" → "${item.markup.ownTextChange.to}"`;
    }
    if (item.markup.addedClasses.length > 0 || item.markup.removedClasses.length > 0) {
      const parts: string[] = [];
      if (item.markup.addedClasses.length > 0) parts.push(`+${item.markup.addedClasses.join(' ')}`);
      if (item.markup.removedClasses.length > 0) parts.push(`-${item.markup.removedClasses.join(' ')}`);
      return `class ${parts.join(' ')}`;
    }
    return undefined;
  };

  const recordItemMeta = (el: BlinkElementState, pair?: AnalyzedPair, isBefore = false) => {
    const changeSummary = pair ? buildPairChangeSummary(pair) : undefined;
    if (el.component || changeSummary) {
      itemMetaByKey[el.structuralKey] = {
        ...(el.component ? { component: el.component } : {}),
        ...(isComponentRoot(el, isBefore) ? { componentRoot: true } : {}),
        ...(changeSummary ? { changeSummary } : {})
      };
    }
  };

  // A component counts as separate only when it comes from its own file; sub-components written in the
  // same file (CardTitle inside Card.tsx) count as part of the component like any other inner element.
  const isFromOtherComponentFile = (el: BlinkElementState, parentEl: BlinkElementState): boolean => {
    const elPaths = getNormalizedPaths(el);
    const parentPaths = getNormalizedPaths(parentEl);
    return (elPaths.sourceFile !== null && parentPaths.sourceFile !== null)
      ? elPaths.sourceFile !== parentPaths.sourceFile
      : Boolean(el.component && parentEl.component && el.component !== parentEl.component);
  };

  const isDistinctEditedNestedComponent = (
    el: BlinkElementState,
    parentEl: BlinkElementState,
    isBefore: boolean
  ): boolean => {
    if (isBefore ? directAnnotatedBefore.has(el.structuralKey) : directAnnotatedAfter.has(el.structuralKey)) {
      return true;
    }
    if (!isFromOtherComponentFile(el, parentEl)) return false;
    const elPaths = getNormalizedPaths(el);
    return (elPaths.sourceFile !== null && editedSet.has(elPaths.sourceFile))
      || ownSheetsFor(elPaths).some(s => editedSet.has(s));
  };

  const findAskedForEditedFile = (el: BlinkElementState): string | null => {
    const paths = getNormalizedPaths(el);
    const ownSheetHit = ownSheetsFor(paths).find(s => editedSet.has(s));
    if (ownSheetHit) return ownSheetHit;
    if (paths.sourceFile && editedSet.has(paths.sourceFile)) return paths.sourceFile;
    const chainSheetHit = ownerChainSheetsFor(paths).find(s => editedSet.has(s));
    if (chainSheetHit) return chainSheetHit;
    const ownerHit = paths.ownerFiles.find(f => editedSet.has(f));
    if (ownerHit) return ownerHit;
    for (const r of el.matchedRules ?? []) {
      const sheet = normalizeProjectPath(r.sheetFile);
      if (sheet && editedSet.has(sheet)) return sheet;
    }
    return null;
  };

  /** 'row' when the element got its own Asked for row; 'folded' into an Asked for row; 'folded-not-checked' into a not-checked component root (R-6). */
  const recordAskedForElement = (el: BlinkElementState, isBefore: boolean): 'row' | 'folded' | 'folded-not-checked' => {
    const ancestors = isBefore ? beforeAncestors(el) : afterAncestors(el);
    const afAnc = ancestors.find(a => askedForByKey.has(a.structuralKey) || notCheckedRootByKey.has(a.structuralKey));
    if (afAnc && !askedForByKey.has(afAnc.structuralKey)) {
      if (foldIntoNotCheckedRoot(el, isBefore)) return 'folded-not-checked';
    } else if (afAnc) {
      const parentEntry = askedForByKey.get(afAnc.structuralKey)!;
      if (!isDistinctEditedNestedComponent(el, parentEntry.el, isBefore)) {
        countFolded(parentEntry.item);
        return 'folded';
      }
    }
    const editedFile = findAskedForEditedFile(el);
    const afItem: BlinkAskedForItem = {
      name: el.name,
      selector: el.selector,
      sourceFile: getNormalizedPaths(el).sourceFile,
      ...(editedFile ? { editedFile } : {}),
      structuralKey: el.structuralKey
    };
    askedFor.push(afItem);
    askedForByKey.set(el.structuralKey, { item: afItem, el });
    return 'row';
  };

  const sharedReasonFor = (component: string): string => {
    const count = input.sharedComponentCounts?.[component];
    return typeof count === 'number' && count > 0
      ? BLINK_TEXT.sharedComponentM2(component, count)
      : BLINK_TEXT.sharedComponentM1(component);
  };

  const findKindARule = (item: AnalyzedPair): BlinkRuleMatch | null => {
    const propsToCheck = new Set<string>(item.declaredChangedProps);
    for (const vp of item.visualDiffProps) {
      propsToCheck.add(vp);
      if (vp === 'row-gap' || vp === 'column-gap') {
        propsToCheck.add('gap');
      }
    }
    for (const prop of propsToCheck) {
      const aDecl = item.after.declared[prop];
      const bDecl = item.before.declared[prop];
      if (aDecl && bDecl && !aDecl.unreadable && !bDecl.unreadable && aDecl.value === bDecl.value) continue;
      if (aDecl?.rule) {
        const sheet = normalizeProjectPath(aDecl.rule.sheetFile);
        if (editedSet.has(sheet)) {
          const verdict = isRuleAddedOrChanged(aDecl.rule, beforeSheetRules, afterSheetRules);
          if (verdict === 'changed') {
            return { ...aDecl.rule, sheetFile: sheet };
          }
          if (verdict === 'unreadable' && !item.unreadableProps.includes(prop)) {
            item.unreadableProps.push(prop);
          }
        }
      }
      if (bDecl?.rule) {
        const sheet = normalizeProjectPath(bDecl.rule.sheetFile);
        if (editedSet.has(sheet)) {
          const verdict = isRuleRemovedOrChanged(bDecl.rule, beforeSheetRules, afterSheetRules);
          if (verdict === 'changed') {
            return { ...bDecl.rule, sheetFile: sheet };
          }
          if (verdict === 'unreadable' && !item.unreadableProps.includes(prop)) {
            item.unreadableProps.push(prop);
          }
        }
      }
    }
    return null;
  };

  const changedEditedMatchedSheet = (item: AnalyzedPair): string | null => {
    for (const r of item.after.matchedRules ?? []) {
      const sheet = normalizeProjectPath(r.sheetFile);
      if (!editedSet.has(sheet)) continue;
      if (isRuleAddedOrChanged(r, beforeSheetRules, afterSheetRules) !== 'unchanged') {
        return sheet;
      }
    }
    for (const r of item.before.matchedRules ?? []) {
      const sheet = normalizeProjectPath(r.sheetFile);
      if (!editedSet.has(sheet)) continue;
      if (isRuleRemovedOrChanged(r, beforeSheetRules, afterSheetRules) !== 'unchanged') {
        return sheet;
      }
    }
    return null;
  };

  const editedRuleTouchedKeys = new Set<string>();
  const editedRuleTouchedSheets = new Map<string, string>();
  const recordEditedRuleTouched = (pair: AnalyzedPair) => {
    const editedSheet = !pair.askedFor ? changedEditedMatchedSheet(pair) : null;
    if (editedSheet) {
      editedRuleTouchedKeys.add(pair.after.structuralKey);
      editedRuleTouchedSheets.set(pair.after.structuralKey, editedSheet);
    }
  };

  const findUntracedEditedFile = (item: AnalyzedPair): string | null => {
    for (const diff of item.untracedDiffs) {
      const aFile = diff.aRule ? normalizeProjectPath(diff.aRule.sheetFile) : '';
      if (aFile && editedSet.has(aFile)) return aFile;
      const bFile = diff.bRule ? normalizeProjectPath(diff.bRule.sheetFile) : '';
      if (bFile && editedSet.has(bFile)) return bFile;
      if (diff.unreadableChanged) {
        const touchedFile = editedRuleTouchedSheets.get(item.after.structuralKey) ?? changedEditedMatchedSheet(item);
        if (touchedFile) return touchedFile;
      }
    }
    return null;
  };

  /**
   * True when no other changed file can explain what an edited rule in `sheet` did to this element: none of its own
   * files, no markup change (a script can cause that), and no changed rule on it or above it, where it inherits from.
   */
  const isOnlyExplainedBy = (sheet: string, item: AnalyzedPair): boolean => {
    const others = new Set([...editedSet, ...externalSet].filter(f => f !== sheet && !isTextFileEdit({ file: f })));
    if (others.size === 0) return true;
    // A script can change this element from anywhere, with a theme it sets on the page for example: then `sheet` has to set every property that changed
    const isSetIn = (el: BlinkElementState, prop: string) => { const f = el.declared[prop]?.rule?.sheetFile; return f !== undefined && normalizeProjectPath(f) === sheet; };
    if ([...others].some(f => /\.[cm]?[jt]sx?$/i.test(f))
      && !Object.keys(readPairStyleChanges(item).changes).every(p => isSetIn(item.after, p) || isSetIn(item.before, p))) return false;
    const paths = [getNormalizedPaths(item.before), getNormalizedPaths(item.after)];
    if (paths.some(p => [p.sourceFile, ...p.ownerFiles].some(f => f && others.has(f)))) return false;
    const { addedClasses, removedClasses, attrChanges, inlineStyleChange, ownTextChange } = item.markup;
    if (addedClasses.length || removedClasses.length || attrChanges.length || inlineStyleChange || ownTextChange) return false;
    if (hasEditedRootOrBodyRuleChange(others, beforeSheetRules, afterSheetRules)) return false;
    // A script can style what this element inherits, from an element above it
    if ([...afterAncestors(item.after), ...beforeAncestors(item.before)].some(el => { const f = getNormalizedPaths(el).sourceFile; return f !== null && others.has(f); })) return false;
    const fromOther = (r: BlinkRuleMatch, isChanged: typeof isRuleAddedOrChanged): boolean =>
      others.has(normalizeProjectPath(r.sheetFile)) && isChanged(r, beforeSheetRules, afterSheetRules) !== 'unchanged';
    return ![item.after, ...afterAncestors(item.after)].some(el => el.matchedRules?.some(r => fromOther(r, isRuleAddedOrChanged)))
      && ![item.before, ...beforeAncestors(item.before)].some(el => el.matchedRules?.some(r => fromOther(r, isRuleRemovedOrChanged)));
  };

  const isOnlyMoved = (item: AnalyzedPair): boolean => {
    const { addedClasses, removedClasses, attrChanges, inlineStyleChange, ownTextChange } = item.markup;
    return item.moved && !item.resized
      && [item.declaredChangedProps, item.unreadableProps, item.untracedDiffs, item.visualDiffProps, addedClasses, removedClasses, attrChanges].every(l => l.length === 0)
      && !inlineStyleChange && !ownTextChange;
  };

  /** An edited file often has several of one component: one that only moved, moved because its changed sibling did. */
  const findSiblingThatMovedIt = (item: AnalyzedPair): AnalyzedPair | undefined => {
    if (item.insideAnnotated || !isComponentRoot(item.after) || !isOnlyMoved(item)) return undefined;
    // The text inside it changed too, also in an element Luci keeps no row for
    if ((item.before.textFingerprint ?? '') !== (item.after.textFingerprint ?? '')) return undefined;
    // So did a long text after its start, an icon, or a state such as aria-pressed
    if ((item.before.contentHash ?? '') !== (item.after.contentHash ?? '') || item.markup.hasIgnoredStateChange) return undefined;
    return analyzed.find(c =>
      c.askedFor && c.after.component === item.after.component && isComponentRoot(c.after)
      && c.after.parentKey === item.after.parentKey && !isOnlyMoved(c) && c.hasAnyChange
      && (c.after.domOrder < item.after.domOrder || Boolean(item.after.inFlexOrGrid && c.after.containerId && c.after.containerId === item.after.containerId))
    );
  };

  const bucketAnalyzedItem = (item: AnalyzedPair) => {
    if (!item.hasAnyChange) return;
    if (item.askedFor) {
      const untracedEditedFile = findUntracedEditedFile(item);
      if (untracedEditedFile) {
        recordItemMeta(item.after, item);
        pushNotChecked({
          name: item.after.name,
          selector: item.after.selector,
          structuralKey: item.after.structuralKey,
          untracedFile: untracedEditedFile,
          reason: BLINK_TEXT.untracedStyleChangeReason(untracedEditedFile)
        }, item.after);
        return;
      }
      const movedBy = findSiblingThatMovedIt(item);
      if (movedBy) {
        const causeName = movedBy.after.name;
        movedAlong.push({
          name: item.after.name,
          selector: item.after.selector,
          reason: BLINK_TEXT.movedReason(causeName, formatMovedDirection(item.dx, item.dy)),
          causeName,
          structuralKey: item.after.structuralKey
        });
        askedForPairs.push(item);
        return;
      }
      const recorded = recordAskedForElement(item.after, false);
      if (recorded === 'row') recordItemMeta(item.after, item);
      // A row, or folded into a not-checked root: it still explains what moved along with it
      if (recorded !== 'folded') askedForPairs.push(item);
      return;
    }

    const kindARule = findKindARule(item);
    if (kindARule) {
      const paths = getNormalizedPaths(item.after);
      const compName = item.after.component || item.after.name;
      const isAnnotatedSheetOnSameComponent =
        hasAnnotation
        && annotatedOwnFiles.has(kindARule.sheetFile)
        && (annotatedComponentNames.has(compName) || (paths.sourceFile !== null && annotatedOwnFiles.has(paths.sourceFile)));

      let reason: string | null = null;
      if (isAnnotatedSheetOnSameComponent) {
        reason = sharedReasonFor(compName);
      } else {
        const uneditedFile = [paths.sourceFile, ...paths.ownerFiles].find(
          (f): f is string => typeof f === 'string' && f.length > 0 && !editedSet.has(f)
        );
        if (uneditedFile) {
          reason = isOnlyExplainedBy(kindARule.sheetFile, item)
            ? BLINK_TEXT.editedFileReason(kindARule.sheetFile)
            : BLINK_TEXT.leakedRuleReason(uneditedFile);
        }
      }

      if (!reason) {
        if (!item.animatedQuiet) {
          recordItemMeta(item.after, item);
          pushNotChecked({
            name: item.after.name,
            selector: item.after.selector,
            structuralKey: item.after.structuralKey
          }, item.after);
        }
        return;
      }

      recordItemMeta(item.after, item);
      const se: BlinkSideEffectItem = {
        kind: 'rule',
        name: item.after.name,
        ...(item.after.component ? { component: item.after.component } : {}),
        selector: item.after.selector,
        sourceFile: paths.sourceFile,
        editedFile: kindARule.sheetFile,
        ...(isOnlyExplainedBy(kindARule.sheetFile, item) ? {} : { fileUnsure: true }),
        reason,
        descendantCount: 0,
        structuralKey: item.after.structuralKey,
        changes: pushBackChangesOf(item)
      };
      sideEffects.push(se);
      sideEffectByKey.set(item.after.structuralKey, se);
      return;
    }

    const srcFile = getNormalizedPaths(item.after).sourceFile;
    // A carousel gives the same class or text to every card by itself, the noted one too
    if (hasAnnotation && srcFile && editedSet.has(srcFile) && !item.movesMore) {
      const mirror = mirrorsByFile.get(srcFile);
      if (mirror) {
        const matchesKindB =
          (!item.remounted && (
            item.markup.addedClasses.some(c => mirror.addedClasses.has(c))
            || item.markup.removedClasses.some(c => mirror.removedClasses.has(c))
          ))
          || item.markup.attrChanges.some(a => mirror.attrTransitions.some(m => m.name === a.name && m.from === a.from && m.to === a.to))
          || (item.markup.inlineStyleChange !== null && mirror.inlineStyleTransitions.some(
            m => isSameInlineStyleChange(m, item.markup.inlineStyleChange!, input.animatedInlineProps?.[item.after.structuralKey])
          ))
          || (item.markup.ownTextChange !== null && mirror.ownTextTransitions.some(
            m => m.from === item.markup.ownTextChange!.from && m.to === item.markup.ownTextChange!.to
          ));

        if (matchesKindB) {
          recordItemMeta(item.after, item);
          const compName = item.after.component || item.after.name;
          const se: BlinkSideEffectItem = {
            kind: 'markup',
            name: item.after.name,
            ...(item.after.component ? { component: item.after.component } : {}),
            selector: item.after.selector,
            sourceFile: srcFile,
            editedFile: srcFile,
            reason: sharedReasonFor(compName),
            descendantCount: 0,
            structuralKey: item.after.structuralKey,
            changes: pushBackChangesOf(item)
          };
          sideEffects.push(se);
          sideEffectByKey.set(item.after.structuralKey, se);
          return;
        }
      }
    }

    if (item.animatedQuiet) return;
    remaining.push(item);
  };

  const causePairByKey = new Map<string, AnalyzedPair>();
  const causeByAncestorKey = new Map<string, AnalyzedPair>();
  const flexCauseByContainer = new Map<string, AnalyzedPair[]>();
  const flowCandidates: AnalyzedPair[] = [];
  const registerCause = (cand: AnalyzedPair) => {
    const key = cand.after.structuralKey;
    if (!causePairByKey.has(key)) causePairByKey.set(key, cand);
    for (const anc of afterAncestors(cand.after)) {
      if (!causeByAncestorKey.has(anc.structuralKey)) {
        causeByAncestorKey.set(anc.structuralKey, cand);
      }
    }
    if (cand.after.containerId && cand.after.inFlexOrGrid) {
      const list = flexCauseByContainer.get(cand.after.containerId);
      if (!list) {
        flexCauseByContainer.set(cand.after.containerId, [cand]);
      } else if (list.length < 2 && list[0]!.after.structuralKey !== key) {
        list.push(cand);
      }
    }
    if (cand.resized || cand.moved || cand.markup.ownTextChange !== null || cand.declaredChangedProps.length > 0) {
      flowCandidates.push(cand);
    }
  };

  const externalBuckets = new Map<string, BlinkNotCheckedItem[]>();

  const hasExternalTouch = (el: BlinkElementState): string | undefined => {
    const paths = getNormalizedPaths(el);
    if (paths.sourceFile && externalSet.has(paths.sourceFile)) return paths.sourceFile;
    const ownerHit = paths.ownerFiles.find(f => externalSet.has(f));
    if (ownerHit) return ownerHit;
    const sheetHit = ownerChainSheetsFor(paths).find(f => externalSet.has(f));
    if (sheetHit) return sheetHit;
    const ruleHit = (el.matchedRules ?? []).find(r => externalSet.has(normalizeProjectPath(r.sheetFile)));
    return ruleHit ? normalizeProjectPath(ruleHit.sheetFile) : undefined;
  };

  const findCause = (
    item: AnalyzedPair,
    isScriptClassSwitch: boolean
  ): { cause: AnalyzedPair; relation: 'ancestor' | 'child' | 'container' | 'flow' } | null => {
    const ancestors = afterAncestors(item.after);
    for (const anc of ancestors) {
      const hit = causePairByKey.get(anc.structuralKey);
      if (hit) return { cause: hit, relation: 'ancestor' };
    }
    if (!item.moved && item.resized && item.declaredChangedProps.length === 0 && item.visualDiffProps.length === 0 && !isScriptClassSwitch) {
      const childHit = causeByAncestorKey.get(item.after.structuralKey);
      if (childHit) return { cause: childHit, relation: 'child' };
    }
    if (
      (item.moved || item.resized)
      && item.after.containerId
      && item.after.inFlexOrGrid
      && (item.visualDiffProps.length === 0 || item.declaredChangedProps.length > 0)
    ) {
      const list = flexCauseByContainer.get(item.after.containerId);
      const sib = list?.find(c => c.after.structuralKey !== item.after.structuralKey);
      if (sib) return { cause: sib, relation: 'container' };
    }
    if (item.moved && !item.resized && item.declaredChangedProps.length === 0 && item.visualDiffProps.length === 0 && !isScriptClassSwitch) {
      for (let i = flowCandidates.length - 1; i >= 0; i--) {
        const c = flowCandidates[i]!;
        if (c.after.domOrder < item.after.domOrder) return { cause: c, relation: 'flow' };
      }
    }
    return null;
  };

  const classifyRemainingItem = (item: AnalyzedPair) => {
    const extFile = hasExternalTouch(item.after);
    if (extFile) {
      recordItemMeta(item.after, item);
      const list = externalBuckets.get(extFile) ?? [];
      list.push({
        name: item.after.name,
        selector: item.after.selector,
        structuralKey: item.after.structuralKey,
        externalFile: extFile
      });
      externalBuckets.set(extFile, list);
      return;
    }

    const untracedEditedFile = findUntracedEditedFile(item);
    if (untracedEditedFile) {
      recordItemMeta(item.after, item);
      pushNotChecked({
        name: item.after.name,
        selector: item.after.selector,
        structuralKey: item.after.structuralKey,
        untracedFile: untracedEditedFile,
        reason: BLINK_TEXT.untracedStyleChangeReason(untracedEditedFile)
      }, item.after);
      return;
    }

    const itemAncestors = afterAncestors(item.after);
    const seAncestor = itemAncestors.find(a => sideEffectByKey.has(a.structuralKey));
    if (seAncestor && item.unreadableProps.length === 0) {
      const parentSe = sideEffectByKey.get(seAncestor.structuralKey)!;
      parentSe.descendantCount += 1;
      parentSe.descendantMessage = BLINK_TEXT.descendantsChanged(parentSe.descendantCount);
      const changes = pushBackChangesOf(item);
      if (changes.length && (parentSe.inside?.length ?? 0) < 200) (parentSe.inside ??= []).push({ key: item.after.structuralKey, selector: item.after.selector, changes });
      else if (changes.length) parentSe.insideUnsure = true;
      return;
    }

    const { sourceFile: srcNorm, ownerFiles } = getNormalizedPaths(item.after);
    const isScriptClassSwitch =
      item.markup.addedClasses.length > 0
      || item.markup.removedClasses.length > 0
      || item.markup.attrChanges.length > 0;
    const hasDisqualifyingMarkupOrState =
      item.markup.inlineStyleChange !== null
      || item.markup.ownTextChange !== null
      || item.markup.hasIgnoredStateChange
      || (isScriptClassSwitch && (item.remounted || (srcNorm !== null && editedSet.has(srcNorm)) || ownerFiles.some(f => editedSet.has(f))));

    const hasUnreadableChange = item.unreadableProps.length > 0 && item.hasVisibleChange;
    const touchedByEditedRule =
      editedRuleTouchedKeys.has(item.after.structuralKey)
      || itemAncestors.some(a => editedRuleTouchedKeys.has(a.structuralKey));
    const hasEditedRuleStyleChange =
      (item.declaredChangedProps.length > 0 || item.visualDiffProps.length > 0 || item.moved || item.resized)
      && touchedByEditedRule;

    const causeMatch = !hasDisqualifyingMarkupOrState && !hasUnreadableChange && !hasEditedRuleStyleChange
      ? findCause(item, isScriptClassSwitch)
      : null;

    const isExplainedRuleFlip =
      item.declaredChangedProps.length === 0
      || (causeMatch !== null && (causeMatch.relation === 'ancestor' || causeMatch.relation === 'container'));

    if (causeMatch && isExplainedRuleFlip) {
      // Inside a not-checked component root: fold into its row (R-6), still a cause for what moved with it
      if (foldIntoNotCheckedRoot(item.after, false)) {
        registerCause(item);
        return;
      }
      const causeName = causeMatch.cause.after.name;
      let reason: string;
      if (item.resized) {
        reason = BLINK_TEXT.resizedReason(causeName);
      } else if (item.moved) {
        reason = BLINK_TEXT.movedReason(causeName, formatMovedDirection(item.dx, item.dy));
      } else {
        reason = BLINK_TEXT.changedReason(causeName);
      }
      movedAlong.push({
        name: item.after.name,
        selector: item.after.selector,
        reason,
        causeName,
        structuralKey: item.after.structuralKey
      });
      registerCause(item);
      return;
    }

    if (foldIntoNotCheckedRoot(item.after, false)) return;
    recordItemMeta(item.after, item);
    pushNotChecked({
      name: item.after.name,
      selector: item.after.selector,
      structuralKey: item.after.structuralKey
    }, item.after);
  };

  const classifyUnmatchedElement = (el: BlinkElementState, isRemoved: boolean) => {
    if (isAskedForElement(el, isRemoved)) {
      if (recordAskedForElement(el, isRemoved) === 'row') recordItemMeta(el, undefined, isRemoved);
      return;
    }
    if (el.animatedQuiet) return;
    const ancestors = isRemoved ? beforeAncestors(el) : afterAncestors(el);
    const seAnc = ancestors.find(a => sideEffectByKey.has(a.structuralKey));
    if (seAnc) {
      const parentSe = sideEffectByKey.get(seAnc.structuralKey)!;
      parentSe.descendantCount += 1;
      parentSe.descendantMessage = BLINK_TEXT.descendantsChanged(parentSe.descendantCount);
      parentSe.insideUnsure = true;
      return;
    }
    const extFile = hasExternalTouch(el);
    if (extFile) {
      recordItemMeta(el, undefined, isRemoved);
      const list = externalBuckets.get(extFile) ?? [];
      list.push({ name: el.name, selector: el.selector, structuralKey: el.structuralKey, externalFile: extFile });
      externalBuckets.set(extFile, list);
    } else if (!foldIntoNotCheckedRoot(el, isRemoved)) {
      recordItemMeta(el, undefined, isRemoved);
      pushNotChecked({ name: el.name, selector: el.selector, structuralKey: el.structuralKey }, el, isRemoved);
    }
  };

  const finalize = (): BlinkClassificationResult => {
    for (const el of matchRes.ambiguousAfter) {
      unattributedNotChecked.push({ name: el.name, selector: el.selector, structuralKey: el.structuralKey });
    }
    for (const el of matchRes.ambiguousBefore) {
      if (!matchRes.ambiguousAfter.some(a => a.structuralKey === el.structuralKey)) {
        unattributedNotChecked.push({ name: el.name, selector: el.selector, structuralKey: el.structuralKey });
      }
    }

    if (
      hasEditedRootOrBodyRuleChange(editedSet, beforeSheetRules, afterSheetRules)
      && !unattributedNotChecked.some(u => u.selector === 'body')
    ) {
      unattributedNotChecked.push({ name: 'body', selector: 'body', structuralKey: 'body' });
    }

    // R-6: an element is listed in one bucket only: not checked, then Side effects, then Asked for, then Moved along
    const listedKeys = new Set<string>(unattributedNotChecked.map(u => u.structuralKey));
    for (const items of externalBuckets.values()) for (const u of items) listedKeys.add(u.structuralKey);
    const keepUnlisted = <T extends { structuralKey: string }>(list: T[]): void => {
      const kept = list.filter(x => !listedKeys.has(x.structuralKey));
      for (const x of kept) listedKeys.add(x.structuralKey);
      list.splice(0, list.length, ...kept);
    };
    // Only the exact way back counts: any other change on the element stays a side effect
    for (const u of input.undoneChanges ?? []) {
      const at = sideEffects.findIndex(s => s.structuralKey === u.key && isPushBackReversed(u.changes, s.changes ?? []));
      if (at === -1) continue;
      const { kind: _kind, reason: _reason, component: _component, changes: _changes, ...undone } = sideEffects.splice(at, 1)[0]!;
      askedFor.push(undone);
    }
    keepUnlisted(sideEffects);
    keepUnlisted(askedFor);
    keepUnlisted(movedAlong);

    const commandSet = new Set((input.commandEditedFiles ?? []).map(normalizeProjectPath).filter(Boolean));
    const externalNotChecked: BlinkExternalNotCheckedGroup[] = [...externalBuckets.entries()]
      .filter(([, items]) => items.length > 0)
      .map(([file, items]) => ({
        file,
        count: items.length,
        message: commandSet.has(file)
          ? BLINK_TEXT.changedByCommand(items.length, file)
          : BLINK_TEXT.changedOutsideAgent(items.length, file),
        items
      }));

    const hasExternalEdits = externalFiles.length > 0;
    const notCheckedCount = unattributedNotChecked.length + externalNotChecked.reduce((sum, g) => sum + g.count, 0);
    const canShowCleanLine = sideEffects.length === 0 && notCheckedCount === 0 && !hasExternalEdits;
    const nonUntracedCount = unattributedNotChecked.filter(u => !u.untracedFile).length;
    const unattributedMessage = nonUntracedCount > 0
      ? BLINK_TEXT.unattributedNotChecked(nonUntracedCount)
      : undefined;

    const annotatedMissing = hasAnnotation && directAnnotatedAfterEls.size === 0;
    let status: BlinkClassificationResult['status'];
    let summaryLine: string | null;

    if (sideEffects.length > 0) {
      status = 'side-effects';
      summaryLine = null;
    } else if (notCheckedCount > 0) {
      status = 'not-checked';
      summaryLine = null;
    } else if (annotatedMissing) {
      status = 'missing-annotated';
      summaryLine = BLINK_TEXT.missingAnnotated(input.annotatedName ?? '');
    } else if (askedFor.length === 0 && movedAlong.length === 0) {
      status = 'no-change';
      summaryLine = noVisibleChangeLine(input);
    } else if (!canShowCleanLine) {
      status = 'not-checked';
      summaryLine = null;
    } else {
      status = 'clean';
      summaryLine = BLINK_TEXT.cleanSummary;
    }

    // Text changed inside, in an element Luci doesn't follow by itself (a <b>, for example)
    for (const se of sideEffects) {
      const pair = analyzed.find(a => a.after.structuralKey === se.structuralKey);
      if (pair && !pair.markup.ownTextChange && (pair.before.textFingerprint ?? '') !== (pair.after.textFingerprint ?? '')
        && !se.inside?.some(e => e.changes.some(c => c.kind === 'text'))) se.insideUnsure = true;
    }
    return {
      status,
      summaryLine,
      ...(coverageLine ? { coverageLine } : {}),
      changesNotChecked: notCheckedCount > 0 || (hasExternalEdits && status !== 'no-change'),
      partlyChecked,
      canShowCleanLine: status === 'clean',
      sideEffects,
      askedFor,
      movedAlong,
      externalNotChecked,
      unattributedNotChecked,
      ...(unattributedMessage ? { unattributedMessage } : {}),
      sharedPageChanges: [],
      ...(Object.keys(itemMetaByKey).length > 0 ? { itemMetaByKey } : {})
    };
  };

  return {
    analyzed,
    askedForPairs,
    remaining,
    analyzePairItem,
    collectMirrors,
    bucketAnalyzedItem,
    registerCause,
    recordEditedRuleTouched,
    classifyRemainingItem,
    classifyUnmatchedElement,
    finalize
  };
}

/**
 * Pure Blink collateral classifier (plan §3.1 B, §3.2, §3.5, §3.6 step 3).
 * Ensures every visible change (including own `text`) lands in `Asked for`, `Moved along`,
 * `Side effect` (or grouped under an ancestor `Side effect`), or `not checked`.
 */
export function classifyBlinkCollateral(input: BlinkClassifyInput): BlinkClassificationResult {
  const setup = prepareClassifySetup(input);
  if (setup.earlyResult) return setup.earlyResult;

  if (setup.sharedFileHit) {
    const sharedMatch = matchBaselineElements(input.before, input.after);
    const collected: { item: BlinkNotCheckedItem; domOrder: number }[] = [];
    for (const pair of sharedMatch.matched) {
      if (pair.before.animatedQuiet || pair.after.animatedQuiet) continue;
      if (computeMatchedPairDiff(pair.before, pair.after, input.compareOptions).hasVisibleChange) {
        collected.push({ item: toSharedNotCheckedItem(pair.after), domOrder: pair.after.domOrder });
      }
    }
    return finalizeSharedFileClassification(input, setup, setup.sharedFileHit, sharedMatch, collected);
  }

  const matchRes = matchBaselineElements(input.before, input.after);
  const rt = createClassifyRuntime(input, setup, matchRes);

  for (const pair of matchRes.matched) rt.analyzePairItem(pair);
  rt.analyzed.sort((a, b) => a.after.domOrder - b.after.domOrder);
  rt.collectMirrors();
  for (const item of rt.analyzed) rt.bucketAnalyzedItem(item);
  for (const cand of rt.askedForPairs) rt.registerCause(cand);
  for (const pair of rt.analyzed) rt.recordEditedRuleTouched(pair);
  for (const item of rt.remaining) rt.classifyRemainingItem(item);
  const addedSorted = [...matchRes.added].sort((a, b) => a.domOrder - b.domOrder);
  const removedSorted = [...matchRes.removed].sort((a, b) => a.domOrder - b.domOrder);
  for (const el of addedSorted) rt.classifyUnmatchedElement(el, false);
  for (const el of removedSorted) rt.classifyUnmatchedElement(el, true);
  return rt.finalize();
}

/** Async chunked version of `classifyBlinkCollateral` (yields every <= 40 ms). */
export async function classifyBlinkCollateralChunked(
  input: BlinkClassifyInput,
  options: BlinkChunkOptions = {}
): Promise<BlinkClassificationResult> {
  const maybeYield = createChunkYielder(options);
  const setup = prepareClassifySetup(input);
  if (setup.earlyResult) return setup.earlyResult;

  if (setup.sharedFileHit) {
    const sharedMatch = await matchBaselineElementsChunked(input.before, input.after, options);
    const collected: { item: BlinkNotCheckedItem; domOrder: number }[] = [];
    for (const pair of sharedMatch.matched) {
      await maybeYield();
      if (pair.before.animatedQuiet || pair.after.animatedQuiet) continue;
      if (computeMatchedPairDiff(pair.before, pair.after, input.compareOptions).hasVisibleChange) {
        collected.push({ item: toSharedNotCheckedItem(pair.after), domOrder: pair.after.domOrder });
      }
    }
    return finalizeSharedFileClassification(input, setup, setup.sharedFileHit, sharedMatch, collected);
  }

  const matchRes = await matchBaselineElementsChunked(input.before, input.after, options);
  await maybeYield();
  const rt = createClassifyRuntime(input, setup, matchRes);

  for (const pair of matchRes.matched) {
    await maybeYield();
    rt.analyzePairItem(pair);
  }
  rt.analyzed.sort((a, b) => a.after.domOrder - b.after.domOrder);
  await maybeYield();
  rt.collectMirrors();
  for (const item of rt.analyzed) {
    await maybeYield();
    rt.bucketAnalyzedItem(item);
  }
  for (const cand of rt.askedForPairs) {
    await maybeYield();
    rt.registerCause(cand);
  }
  for (const pair of rt.analyzed) {
    await maybeYield();
    rt.recordEditedRuleTouched(pair);
  }
  for (const item of rt.remaining) {
    await maybeYield();
    rt.classifyRemainingItem(item);
  }
  const addedSorted = [...matchRes.added].sort((a, b) => a.domOrder - b.domOrder);
  const removedSorted = [...matchRes.removed].sort((a, b) => a.domOrder - b.domOrder);
  for (const el of addedSorted) {
    await maybeYield();
    rt.classifyUnmatchedElement(el, false);
  }
  for (const el of removedSorted) {
    await maybeYield();
    rt.classifyUnmatchedElement(el, true);
  }
  return rt.finalize();
}

export const blinkContextGetResponseSchema = z.object({
  serverBaselineAt: z.number(),
  framework: z.string(),
  buildSystem: z.string(),
  supported: z.boolean(),
  editTracking: z.object({
    active: z.boolean(),
    agents: z.array(z.string()),
    /** Every active agent has a Stop hook, so only its Stop record ends a turn. */
    turnEnd: z.boolean().optional(),
    /** The On spec gate runs on Claude Code's Stop and may send it back to keep working. */
    gateStop: z.boolean().optional()
  })
});
export type BlinkContextGetResponse = z.infer<typeof blinkContextGetResponseSchema>;

export const BLINK_SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);

/** One line of .luci/local/edited-files.jsonl, as Luci's hooks write it. */
export const blinkEditRecordSchema = z.object({
  /** Before an edit, after it, the agent's Stop, or the On spec gate's decision on that Stop. */
  phase: z.enum(['pre', 'post', 'stop', 'gate']),
  serverAt: z.number(),
  /** `post` only: when the file was last written, by its own time stamp. Absent in older records. */
  writtenAt: z.number().optional(),
  /** Project-relative; on file `pre` and `post` records (absent on `stop`, `gate`, and shell `pre`). */
  file: z.string().optional(),
  agent: z.string().optional(),
  tool: z.string().optional(),
  toolUseId: z.string().optional(),
  session: z.string().optional(),
  stopHookActive: z.boolean().optional(),
  /** `gate` only: the agent was sent back, so its turn isn't over. */
  blocked: z.boolean().optional()
});
export type BlinkEditRecord = z.infer<typeof blinkEditRecordSchema>;

/** True when `record` is a shell `PreToolUse` evidence record (`Bash` or `PowerShell`, no `file`). */
export function isBlinkShellRecord(record: Pick<BlinkEditRecord, 'phase' | 'file' | 'tool'>): boolean {
  return record.phase === 'pre' && !record.file && typeof record.tool === 'string' && BLINK_SHELL_TOOLS.has(record.tool);
}

/** True for a plain text file (`.md` or `.txt`): On spec doesn't hold an agent for its edits. MDX is code. */
export function isTextFileEdit(record: Pick<BlinkEditRecord, 'file'>): boolean {
  return record.file !== undefined && /\.(?:md|txt)$/i.test(record.file);
}

/** True when two edit records belong to the same session (or either omits `session`). */
export function isSameBlinkSession(a: Pick<BlinkEditRecord, 'session'>, b: Pick<BlinkEditRecord, 'session'>): boolean {
  return !a.session || !b.session || a.session === b.session;
}

export const blinkRecordsResponseSchema = z.object({
  serverNow: z.number(),
  records: z.array(blinkEditRecordSchema)
});
export type BlinkRecordsResponse = z.infer<typeof blinkRecordsResponseSchema>;

export const blinkContextPostRequestSchema = z.object({
  tabId: z.string().min(1).max(200),
  baselineAt: z.number(),
  oldestTabBaselineAt: z.number(),
  hmrUrls: z.array(z.string().max(4096)).max(1000).optional(),
  loadedStylesheets: z.array(z.string().max(4096)).max(1000).default([]),
  ownerFiles: z.array(z.string().max(4096)).max(2000).default([]),
  /** Same-origin module URLs the page has loaded, so a change on disk to one of them is noticed. */
  loadedModules: z.array(z.string().max(4096)).max(2000).optional(),
  /** `quiet`: the check made before a quiet baseline refresh. Missing means `compare`. */
  mode: z.enum(['quiet', 'compare']).optional(),
  /** The end of the turn being compared: records after it belong to the next one. */
  until: z.number().optional()
});
export type BlinkContextPostRequest = z.infer<typeof blinkContextPostRequestSchema>;

export const blinkContextPostResponseSchema = z.object({
  editedFiles: z.array(z.string()),
  externalEditedFiles: z.array(z.string()),
  commandEditedFiles: z.array(z.string()).optional(),
  sharedFileEdited: z.string().nullable(),
  singleComponentStylesheets: z.array(z.string()),
  singleComponentSheetImporters: z.record(z.string(), z.string()).optional(),
  /** In how many places the edited components are used; only the ones where that is certain. */
  sharedComponentCounts: z.record(z.string(), z.number().int().min(2)).optional(),
  noRecords: z.boolean(),
  guardError: z.boolean(),
  editTrackingActive: z.boolean(),
  /** `quiet` only: the server's time before it looked, for the refreshed baseline. */
  serverNow: z.number().optional(),
  /** `quiet` only: the records since the baseline, read together with the disk check. */
  records: z.array(blinkEditRecordSchema).optional()
});
export type BlinkContextPostResponse = z.infer<typeof blinkContextPostResponseSchema>;

export const BLINK_SUMMARY_BUCKETS = ['side-effect', 'asked-for', 'moved-along', 'not-checked'] as const;
export type BlinkSummaryBucket = (typeof BLINK_SUMMARY_BUCKETS)[number];

export const BLINK_SUMMARY_STATUSES = ['clean', 'side-effects', 'not-checked', 'no-change', 'missing-annotated'] as const;

export const blinkSummaryFindingSchema = z.object({
  bucket: z.enum(BLINK_SUMMARY_BUCKETS),
  name: z.string().max(300),
  selector: z.string().max(10000),
  sourceFile: z.string().max(1000).nullable(),
  editedFile: z.string().max(1000).nullable().optional(),
  reason: z.string().max(2000),
  insideCount: z.number().int().nonnegative()
});
export type BlinkSummaryFinding = z.infer<typeof blinkSummaryFindingSchema>;

export const blinkSummaryFileSchema = z.object({
  file: z.string().min(1).max(1000),
  askedFor: z.number().int().nonnegative(),
  movedAlong: z.number().int().nonnegative(),
  sideEffects: z.number().int().nonnegative(),
  notChecked: z.number().int().nonnegative()
});
export type BlinkSummaryFile = z.infer<typeof blinkSummaryFileSchema>;

export const blinkSummarySchema = z.object({
  version: z.literal(1),
  updatedAt: z.string().min(1).max(100),
  pageUrl: z.string().min(1).max(2000),
  status: z.enum(BLINK_SUMMARY_STATUSES),
  summaryLine: z.string().min(1).max(500).nullable(),
  /** The agent was still working: not its turn's result yet. */
  preview: z.boolean().optional(),
  counts: z.object({
    askedFor: z.number().int().nonnegative(),
    movedAlong: z.number().int().nonnegative(),
    sideEffects: z.number().int().nonnegative(),
    notChecked: z.number().int().nonnegative()
  }),
  /**
   * At most 20 findings, written in the order they are kept: one per edited file, then not checked, Side effects,
   * Asked for, and Moved along only in slots left over. `counts` stay the true totals.
   */
  findings: z.array(blinkSummaryFindingSchema).max(20),
  files: z.array(blinkSummaryFileSchema).max(500).optional(),
  /** Present only when findings were capped: how many findings of each kind are not listed in `findings`. */
  leftOut: z.object({
    notChecked: z.number().int().nonnegative(),
    sideEffects: z.number().int().nonnegative(),
    askedFor: z.number().int().nonnegative(),
    movedAlong: z.number().int().nonnegative()
  }).optional()
});
export type BlinkSummary = z.infer<typeof blinkSummarySchema>;

/** Turn a POST /blink/context response into the classifier's edit-tracking and guard fields. */
export function blinkContextToClassifyFields(ctx: BlinkContextPostResponse): Pick<
  BlinkClassifyBaseInput,
  'hooksInstalled' | 'guardError' | 'missingAgentEditList' | 'editedFiles' | 'externalEditedFiles' | 'commandEditedFiles' | 'sharedFileEdited' | 'singleComponentStylesheets' | 'singleComponentSheetImporters' | 'sharedComponentCounts'
> {
  return {
    hooksInstalled: ctx.editTrackingActive,
    guardError: ctx.guardError,
    missingAgentEditList: ctx.noRecords,
    editedFiles: ctx.editedFiles,
    externalEditedFiles: ctx.externalEditedFiles,
    ...(ctx.commandEditedFiles?.length ? { commandEditedFiles: ctx.commandEditedFiles } : {}),
    sharedFileEdited: ctx.sharedFileEdited,
    singleComponentStylesheets: ctx.singleComponentStylesheets,
    ...(ctx.singleComponentSheetImporters ? { singleComponentSheetImporters: ctx.singleComponentSheetImporters } : {}),
    ...(ctx.sharedComponentCounts ? { sharedComponentCounts: ctx.sharedComponentCounts } : {})
  };
}
