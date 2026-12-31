/**
 * On spec devtool UI (v0.7, Brief 01 req. 1-4, 14-20, 22-23, 25):
 * - Calm result pill beside the dev toolbar ("1/1 on spec" / "0/1 on spec · 1 drift") with Lucide paw-print
 *   that settles over 200ms ease-out when earned (off under prefers-reduced-motion).
 * - Annotate-style on-page component pins anchored directly to each tracked element,
 *   with a focused single-component popover + element highlight ring on hover/click.
 * - Compact overview panel with icon-only Re-check, pins toggle, single-line Copy report,
 *   human-readable labels (raw CSS selectors tucked inside "Why this rule?"), and full
 *   Excuse / Update rule / Send back / Why this rule? / one-time role prompt flows.
 * - Optional on-page hover badge (off by default).
 */
import { h, render } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  BLINK_TEXT,
  SPEC_MATCHES_PHRASE,
  SPEC_REASON_MESSAGES,
  SPEC_STATE_LABELS,
  formatBlinkStyleChanges,
  formatDriftDetail,
  formatRuleOrigin,
  formatSpecReport,
  formatSpecSummary,
  formatUrgentPill,
  formatWidthNotCheckedNote,
  getRuleChallengeStatus,
  summarizeSpecCounts,
  type BlinkClassificationResult,
  type OnSpecConfig,
  type RuleMeta,
  type SpecComponent,
  type SpecStateKind,
  type SpecTaskState,
  type SpecVerdictReason
} from '@luci-dev/format/capture';
import type { FigmaLayerEntry } from '@luci-dev/format/figma';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import {
  Badge,
  Count,
  Icon,
  IconCheck,
  IconClose,
  IconCopy,
  IconFigmaDiff,
  IconHide,
  IconImport,
  IconInfo,
  IconLocalOverride,
  IconLocate,
  IconOnSpec,
  IconReset,
  IconSelect,
  IconSuccess,
  IconWarning,
  UI_CSS,
  loadFonts
} from '@luci-dev/ui';
import { pushBackChangeId, routeOf, splitPushBackChanges, type PushBackChange, type PushBackInside } from '@luci-dev/format/feedback';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import { applyBeforePeek, restorePeek, type PeekRestore, type StyleChange } from './blinkPeek.js';
import { FigmaPanel, PointingBanner, type FigmaMatchedRuleView, type FigmaPanelCallbacks, type FigmaPanelData } from './figmaPanel.js';
import type { BlinkButtonState } from './blinkButton.js';
import { ButtonSpinner } from './loading.js';
import { COMPACT_CSS, ON_SPEC_CSS } from './styles.js';
import { readUiPrefs, UI_PREFS_EVENT } from './theme.js';
import type { StorageLike } from './devSettings.js';

export const ON_SPEC_TAG = 'luci-on-spec';
export const PENDING_REVEAL_TTL_MS = 5000;
/** Per page: the result the person opened or dismissed. Its pill stays away until the result changes. */
export const SEEN_RESULT_KEY = 'luci.onSpec.seenResult';
/** Phones keep the corner pill: the toolbar's Blink button does not fit there. */
/** Between the toolbar, the result pill and whatever opens past it (space-8). */
const PILL_GAP = 8;

function readSeenResults(store: StorageLike | undefined): Record<string, string> {
  try { return (JSON.parse(store?.getItem(SEEN_RESULT_KEY) ?? 'null') as Record<string, string> | null) ?? {}; } catch { return {}; }
}

const shortHash = (text: string): string => {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return h.toString(36);
};

export interface OnSpecRemovedRuleUndo {
  fileName: string;
  markdown: string;
  meta?: RuleMeta;
  figmaLayers?: Record<string, FigmaLayerEntry>;
  selector?: string;
  componentId?: string;
}

/** A Side effect row, whole: every element in it, and what changed on them. */
export interface PushBackRequest {
  changeId: string;
  name: string;
  reason: string;
  file?: string;
  /** What changed on every element, and on each `items` entry what changed only there. */
  changes: PushBackChange[];
  items: { key: string; selector: string; component?: string; changedInside: boolean; changes: PushBackChange[]; inside?: PushBackInside[]; insideUnsure?: boolean }[];
  keep: string[];
}
export type PushBackOutcome = { state: 'sent' | 'copied' } | { state: 'failed'; text: string };

export interface OnSpecCallbacks {
  onExcuse: (input: { componentId: string; reason: string; role: ReviewerRole }) => Promise<void>;
  onUpdateRule: (input: { componentId: string; ruleFile: string; selector: string; role: ReviewerRole }) => Promise<void>;
  onOverrideFigmaRule?: (input: { ruleFile: string; part: string; property: string; localValue: string; reason: string; role: ReviewerRole }) => Promise<void>;
  onAnswerFigmaQuestion?: FigmaPanelCallbacks['onAnswerQuestion'];
  onDecideFigmaDiff?: FigmaPanelCallbacks['onDecideDiff'];
  onChangeFigmaMatch?: FigmaPanelCallbacks['onChangeLayerMatch'];
  onStartFigmaPicker?: FigmaPanelCallbacks['onStartPicker'];
  onCancelFigmaPicker?: FigmaPanelCallbacks['onCancelPicker'];
  onSendBack: (input: { componentId: string; note?: string; role: ReviewerRole }) => Promise<void>;
  onMarkReviewed: (input: { ruleFile: string; role: ReviewerRole }) => Promise<void>;
  onAddRule: (input: { component: SpecComponent }) => Promise<{ ruleFile: string } | void>;
  onRemoveRule?: (input: { ruleFile: string; selector?: string }) => Promise<{ undo?: OnSpecRemovedRuleUndo } | void>;
  onRestoreRule?: (undo: OnSpecRemovedRuleUndo) => Promise<void>;
  onCheckNow: () => Promise<void>;
  onSaveRole: (role: ReviewerRole) => Promise<void>;
  onKeepChanges?: () => Promise<void>;
  /** Push a Side effect row back: a note for the agent, else the text on the clipboard, else the text to select. */
  onPushBack?: (request: PushBackRequest) => Promise<PushBackOutcome>;
  verdictForElement?: (el: Element) => SpecComponent | null;
  /** What the toolbar's Blink button shows. */
  onBlinkButton?: (state: BlinkButtonState) => void;
  /** The room the result pill takes beside the toolbar (0 while it is away): cards open past it. */
  onPillRoom?: (px: number) => void;
  /** The result pill was dismissed with the keyboard: its button is gone, so the focus needs a place. */
  onPillClosedByKey?: () => void;
}

export interface BlinkChangesViewData {
  enabled: boolean;
  supported: boolean;
  disconnected?: boolean;
  editTrackingActive: boolean;
  classification: BlinkClassificationResult | null;
  peekStylesByKey?: Readonly<Record<string, Record<string, StyleChange>>>;
  /** The agent's turn hasn't ended yet, so this result is a preview (Changes tab only). */
  preview?: boolean;
  /** The side effects with an open push back note, by change id. */
  pushedBack?: readonly string[];
}

export interface OnSpecStateView {
  state: SpecTaskState;
  rulesMeta: Record<string, RuleMeta>;
  report: string;
  settings: Required<OnSpecConfig>;
  profile: { role: ReviewerRole; saved: boolean };
  figma?: FigmaPanelData;
  blink?: BlinkChangesViewData;
  /** A check is running: of the agent's changes after its turn, or any other. */
  checking?: 'turn' | 'other' | undefined;
  /** The first checks after a page load are still running. */
  loading?: boolean;
  /** The toolbar is closed to its round button: the result pill waits until it opens. */
  toolbarClosed?: boolean;
}

export interface OnSpecMountOptions {
  doc?: Document;
  initial: OnSpecStateView;
  callbacks: OnSpecCallbacks;
  /** Where the results the person has seen are kept, for a reload. Never named "storage": the extension's build imports its own for that name. */
  seenStore?: StorageLike;
}

export interface OnSpecHandle {
  readonly host: HTMLElement;
  update(next: Partial<OnSpecStateView>): void;
  /** Reveal on-page paw pins; optionally focus/highlight one component by selector. */
  revealPins(options?: { selector?: string; openPopover?: boolean }): void;
  open(): void;
  close(): void;
  /** Open or close the panel, as the toolbar's Blink button does. */
  toggle(): void;
  destroy(): void;
}

function StateIcon({ state, earned }: { state: SpecStateKind; earned?: boolean }) {
  if (state === 'on-spec') {
    return (
      <span class={earned ? 'os-paw-earned' : undefined}>
        <Icon icon={IconOnSpec} size="compact" />
      </span>
    );
  }
  if (state === 'drift') return <Icon icon={IconWarning} size="compact" />;
  if (state === 'excused') return <Icon icon={IconSuccess} size="compact" />;
  return <Icon icon={IconInfo} size="compact" />;
}

const normalizeRuleKey = (ruleFile: string) => ruleFile.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
const badgeLabel = (comp: { state: SpecStateKind; reason?: SpecVerdictReason }): string =>
  comp.reason === 'width-not-checked' ? 'Not checked' : SPEC_STATE_LABELS[comp.state];

function findLiveElement(doc: Document, selector: string): Element | null {
  if (!selector) return null;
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

function elementSnippet(el: Element | null): string {
  if (!el) return '';
  const text = el.getAttribute('aria-label') || (el as HTMLElement).innerText || el.textContent || '';
  const raw = text.trim().replace(/\s+/g, ' ');
  return raw.length > 36 ? `${raw.slice(0, 35)}…` : raw;
}

function componentTitle(name: string, snippet: string): string {
  const showSnippet = snippet && snippet.toLowerCase() !== name.toLowerCase();
  return showSnippet ? `${name} | "${snippet}"` : name;
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)));

interface PendingRoleAction {
  label: string;
  run: (role: ReviewerRole) => Promise<void>;
}

interface PinEntry {
  comp: SpecComponent;
  el: Element;
  rect: DOMRect;
  snippet: string;
}

interface RevealRequest {
  seq: number;
  selector?: string;
  openPopover?: boolean;
}

interface ExternalSnapshot {
  data: OnSpecStateView;
  open: boolean;
  revealReq: RevealRequest | null;
}

interface OnSpecStore {
  get(): ExternalSnapshot;
  setOpen(v: boolean): void;
  subscribe(fn: () => void): () => void;
  /** The view's own open and close (it knows which tab is most urgent). */
  toggle(): void;
}

interface OnSpecViewProps {
  doc: Document;
  store: OnSpecStore;
  callbacks: OnSpecCallbacks;
  seenStore?: StorageLike | undefined;
}

const CHANGES_LANDMARK_NAMES: Readonly<Record<string, string>> = {
  header: 'Header',
  nav: 'Navigation',
  main: 'Main',
  aside: 'Sidebar',
  footer: 'Footer'
};

const CHANGES_ROLE_NAMES: Readonly<Record<string, string>> = {
  banner: 'Header',
  navigation: 'Navigation',
  main: 'Main',
  complementary: 'Sidebar',
  contentinfo: 'Footer'
};

function truncateChangesText(text: string, max = 48): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function readChangesElementText(el: Element | null, fallbackName: string): string {
  if (el) {
    const tag = el.tagName.toLowerCase();
    if (tag !== 'button' && tag !== 'a' && !/^h[1-6]$/.test(tag)) {
      const heading = el.querySelector('h1, h2, h3, h4, h5, h6');
      const hText = heading?.textContent?.replace(/\s+/g, ' ').trim();
      if (hText) return truncateChangesText(hText);
    }
    const text = el.textContent?.replace(/\s+/g, ' ').trim();
    if (text) return truncateChangesText(text);
    const aria = el.getAttribute('aria-label')?.trim();
    if (aria) return truncateChangesText(aria);
  }
  return truncateChangesText(fallbackName);
}

function readChangesSectionName(doc: Document, el: Element | null): string {
  if (!el) return '';
  let fallbackMain = '';
  let cur: Element | null = el.parentElement;
  if (!cur) {
    const root = el.getRootNode?.();
    if (root && 'host' in root && root.host instanceof Element) cur = root.host;
  }
  let steps = 0;
  while (cur && steps++ < 40) {
    const dataSection = cur.getAttribute('data-section')?.trim();
    if (dataSection) return truncateChangesText(dataSection, 40);
    const tag = cur.tagName.toLowerCase();
    const role = (cur.getAttribute('role') ?? '').trim().toLowerCase();
    const isLandmarkOrSection = tag === 'section' || tag in CHANGES_LANDMARK_NAMES || role === 'region' || role in CHANGES_ROLE_NAMES;
    if (isLandmarkOrSection) {
      const aria = cur.getAttribute('aria-label')?.trim();
      if (aria) return truncateChangesText(aria, 40);
      const labelledBy = cur.getAttribute('aria-labelledby')?.trim();
      if (labelledBy) {
        const labelText = labelledBy
          .split(/\s+/)
          .map(id => doc.getElementById(id)?.textContent?.trim() ?? '')
          .filter(Boolean)
          .join(' ');
        if (labelText) return truncateChangesText(labelText, 40);
      }
      if (tag === 'section' || role === 'region') {
        const headings = Array.from(cur.querySelectorAll('h1, h2, h3, h4, h5, h6'));
        const sectionHeading = headings.find(h => !el.contains(h));
        const hText = sectionHeading?.textContent?.replace(/\s+/g, ' ').trim();
        if (hText) return truncateChangesText(hText, 40);
      }
      if (tag === 'main' || role === 'main') {
        if (!fallbackMain) fallbackMain = 'Main';
      } else if (tag in CHANGES_LANDMARK_NAMES) {
        return CHANGES_LANDMARK_NAMES[tag]!;
      } else if (role in CHANGES_ROLE_NAMES) {
        return CHANGES_ROLE_NAMES[role]!;
      }
    }
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else {
      const root = cur.getRootNode?.();
      cur = root && 'host' in root && root.host instanceof Element ? root.host : null;
    }
  }
  return fallbackMain;
}

function formatFallbackPeekChangeLine(styles: Readonly<Record<string, StyleChange>> | undefined): string {
  if (!styles) return '';
  const entries = Object.entries(styles);
  if (entries.length === 0) return '';
  const nonAutoSize = entries.filter(([k]) => k !== 'width' && k !== 'height');
  const chosen = nonAutoSize.length > 0 ? nonAutoSize : entries;
  return formatBlinkStyleChanges(Object.fromEntries(chosen));
}

interface ChangesGroupEntry {
  name: string;
  selector: string;
  structuralKey: string;
  text: string;
  section: string;
  descendantCount: number;
  descendantMessage?: string;
  component?: string;
  /** What Push back sends (Side effects only). */
  changes: PushBackChange[];
  fileUnsure?: boolean;
  inside?: PushBackInside[];
  insideUnsure?: boolean;
}

interface ChangesGroup {
  id: string;
  bucket: 'side-effect' | 'asked-for' | 'not-checked';
  component: string;
  variant: string;
  changeLine: string;
  reasonLine: string;
  changeKey: string;
  allowPeek: boolean;
  editedFile?: string;
  items: ChangesGroupEntry[];
  differentFromOtherCount: number;
}

function OnSpecView({ doc, store, callbacks, seenStore }: OnSpecViewProps) {
  const win = doc.defaultView ?? window;
  const [snap, setSnap] = useState<ExternalSnapshot>(() => store.get());
  useEffect(() => {
    const sync = () => setSnap(store.get());
    // An update between the first render and now would be missed
    sync();
    return store.subscribe(sync);
  }, [store]);
  const { data, open, revealReq } = snap;
  const setOpen = (v: boolean) => store.setOpen(v);

  const { state, rulesMeta, report, settings, profile, figma, blink } = data;
  // The saved state has every page; the actions of a row read its element from this one
  const page = win.location.pathname;
  const components = useMemo(
    () => state.components.filter(c => !c.id.includes('::/') || c.id.endsWith(`::${page}`)),
    [state.components, page]
  );
  const [panelTab, setPanelTab] = useState<'on-spec' | 'changes' | 'figma'>('on-spec');
  const [keepBusy, setKeepBusy] = useState(false);
  const [pushBacks, setPushBacks] = useState<Record<string, { state: 'sending' } | PushBackOutcome>>({});
  // Also while the first click hasn't rendered yet
  const pushingBack = useRef(new Set<string>());
  const [activePeekRowId, setActivePeekRowId] = useState<string | null>(null);
  const peekRestoreRef = useRef<PeekRestore[]>([]);
  const [changesHighlightSelectors, setChangesHighlightSelectors] = useState<string[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [side, setSide] = useState<'left' | 'right'>(() => (readUiPrefs(doc).dock === 'left' ? 'right' : 'left'));
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  // Re-check (Lucas, 11 Dec): checking, then Checked for 2 s and Re-check disabled for 3 s; or Failed for 3 s
  const [checkState, setCheckState] = useState<'idle' | 'checking' | 'done' | 'cooldown' | 'failed'>('idle');
  const checkDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [whyOpenId, setWhyOpenId] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<{ id: string; kind: 'excuse' | 'update' | 'send-back' | 'remove' | 'choose-figma-rule' } | null>(null);
  const [chosenFigmaLayerKey, setChosenFigmaLayerKey] = useState<string>('');
  const [addedUndo, setAddedUndo] = useState<{ id: string; selector: string; ruleFile: string } | null>(null);
  const addedUndoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [removedUndo, setRemovedUndo] = useState<OnSpecRemovedRuleUndo | null>(null);
  const [excuseReason, setExcuseReason] = useState('');
  const [sendBackNote, setSendBackNote] = useState('');
  const [overrideMode, setOverrideMode] = useState(false);
  const [overridePart, setOverridePart] = useState('container');
  const [overrideProp, setOverrideProp] = useState('padding');
  const [overrideVal, setOverrideVal] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [copiedFigmaLink, setCopiedFigmaLink] = useState(false);
  const [figmaPointing, setFigmaPointing] = useState(false);
  const [pointingMatch, setPointingMatch] = useState<{ label: string } | null>(null);
  const anyPointing = figmaPointing || pointingMatch !== null;
  const [pendingRole, setPendingRole] = useState<PendingRoleAction | null>(null);
  const [chosenRole, setChosenRole] = useState<ReviewerRole>(profile.role);

  // On-page Annotate-style pins: calm by default, auto-shown on drift, panel open, or after save
  const [pinsVisible, setPinsVisible] = useState(false);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  // "Show on page" can move the panel to the other side, until it closes
  const [panelAway, setPanelAway] = useState(false);
  const panelSide = panelAway ? (side === 'left' ? 'right' : 'left') : side;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const clearPanelRef = useRef<() => void>(() => {});
  useEffect(() => () => clearPanelRef.current(), []);

  // Track newly earned On spec IDs & drift transitions
  const prevStatesRef = useRef<Map<string, SpecStateKind>>(new Map());
  const pendingRevealRef = useRef<{ selector: string; expiresAt: number } | null>(null);
  const pendingRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPendingReveal = () => {
    if (pendingRevealTimerRef.current) {
      clearTimeout(pendingRevealTimerRef.current);
      pendingRevealTimerRef.current = null;
    }
    pendingRevealRef.current = null;
  };
  const [earnedIds, setEarnedIds] = useState<Set<string>>(new Set());
  const [pillEarned, setPillEarned] = useState(false);

  useEffect(() => () => clearPendingReveal(), []);

  // Optional hover badge state (off by default)
  const [hoverInfo, setHoverInfo] = useState<{ state: SpecStateKind; reason?: SpecVerdictReason; name: string; x: number; y: number } | null>(null);

  useEffect(() => {
    setChosenRole(profile.role);
  }, [profile.role]);

  useEffect(() => {
    const syncDock = () => setSide(readUiPrefs(doc).dock === 'left' ? 'right' : 'left');
    doc.addEventListener(UI_PREFS_EVENT, syncDock);
    return () => doc.removeEventListener(UI_PREFS_EVENT, syncDock);
  }, [doc]);

  useEffect(() => {
    const prev = prevStatesRef.current;
    const newlyEarned = new Set<string>();
    let newDrift = false;
    for (const c of components) {
      const prevState = prev.get(c.id);
      if (c.state === 'on-spec' && prevState && prevState !== 'on-spec') {
        newlyEarned.add(c.id);
      }
      if (c.state === 'drift' && prevState !== 'drift') {
        newDrift = true;
      }
    }
    prevStatesRef.current = new Map(components.map(c => [c.id, c.state]));
    if (newDrift) setPinsVisible(true);
    if (newlyEarned.size > 0) {
      setEarnedIds(newlyEarned);
      setPillEarned(true);
      const t = setTimeout(() => { setEarnedIds(new Set()); setPillEarned(false); }, 350);
      return () => clearTimeout(t);
    }
  }, [components]);

  // Clear selected pin if its component was pruned
  useEffect(() => {
    if (selectedPinId && !components.some(c => c.id === selectedPinId)) {
      setSelectedPinId(null);
    }
  }, [components, selectedPinId]);

  // Handle explicit revealPins requests (e.g. after Save to project or "Show pin" click)
  useEffect(() => {
    if (!revealReq) return;
    setPinsVisible(true);
    setLayoutTick(t => t + 1);
    if (revealReq.selector) {
      const targetComp = components.find(c => c.selector === revealReq.selector) ?? null;
      const el = findLiveElement(doc, revealReq.selector);
      if (el && revealReq.openPopover) {
        try { (el as HTMLElement).scrollIntoView?.({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
      }
      if (revealReq.openPopover) {
        if (targetComp) {
          clearPendingReveal();
          setOpen(false);
          setSelectedPinId(targetComp.id);
        } else {
          // On Spec check may still be finishing when Show on page is clicked (e.g. right after Save to project)
          clearPendingReveal();
          pendingRevealRef.current = {
            selector: revealReq.selector,
            expiresAt: Date.now() + PENDING_REVEAL_TTL_MS
          };
          pendingRevealTimerRef.current = setTimeout(() => {
            pendingRevealTimerRef.current = null;
            pendingRevealRef.current = null;
          }, PENDING_REVEAL_TTL_MS);
        }
      } else {
        clearPendingReveal();
      }
    }
  }, [revealReq?.seq]);

  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending) return;
    if (Date.now() > pending.expiresAt) {
      clearPendingReveal();
      return;
    }
    const targetComp = components.find(c => c.selector === pending.selector) ?? null;
    if (!targetComp) return;
    clearPendingReveal();
    setOpen(false);
    setSelectedPinId(targetComp.id);
  }, [components]);

  // Keep pin coordinates synced with page scroll & resize while pins or highlight are active
  useEffect(() => {
    if (!pinsVisible && !hoveredId && !selectedPinId && changesHighlightSelectors.length === 0) return;
    let raf = 0;
    const bump = () => {
      if (raf) return;
      raf = win.requestAnimationFrame(() => {
        raf = 0;
        setLayoutTick(t => t + 1);
      });
    };
    win.addEventListener('scroll', bump, true);
    win.addEventListener('resize', bump);
    return () => {
      if (raf) win.cancelAnimationFrame(raf);
      win.removeEventListener('scroll', bump, true);
      win.removeEventListener('resize', bump);
    };
  }, [win, pinsVisible, hoveredId, selectedPinId, changesHighlightSelectors]);

  // Escape closes an open pin popover or the overview panel
  useEffect(() => {
    if (!selectedPinId && !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (anyPointing) return;
      if (selectedPinId) { setSelectedPinId(null); return; }
      if (open) store.setOpen(false);
    };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [doc, selectedPinId, open, anyPointing, store]);

  useEffect(() => {
    if (!settings.hoverBadge || !callbacks.verdictForElement) {
      setHoverInfo(null);
      return;
    }
    const onMove = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || target.closest(`[${LUCI_UI_ATTRIBUTE}]`)) {
        setHoverInfo(null);
        return;
      }
      const verdict = callbacks.verdictForElement?.(target);
      if (!verdict) {
        setHoverInfo(null);
        return;
      }
      const r = target.getBoundingClientRect();
      setHoverInfo({
        state: verdict.state,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        name: verdict.name,
        x: Math.max(8, Math.min(r.left, (win.innerWidth || 1200) - 180)),
        y: Math.max(8, r.top - 28)
      });
    };
    const onLeave = () => setHoverInfo(null);
    doc.addEventListener('pointermove', onMove, true);
    doc.addEventListener('pointerleave', onLeave, true);
    return () => {
      doc.removeEventListener('pointermove', onMove, true);
      doc.removeEventListener('pointerleave', onLeave, true);
    };
  }, [doc, win, settings.hoverBadge, callbacks.verdictForElement]);

  // Compute live pin positions for components present on this page
  const livePins = useMemo<PinEntry[]>(() => {
    void layoutTick;
    const out: PinEntry[] = [];
    for (const comp of components) {
      const el = findLiveElement(doc, comp.selector);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      out.push({ comp, el, rect, snippet: elementSnippet(el) });
    }
    return out;
  }, [doc, components, layoutTick]);

  const pinById = useMemo(() => new Map(livePins.map(p => [p.comp.id, p])), [livePins]);

  // Notice when an SPA mounts missing pinned elements after getSpec() already loaded
  useEffect(() => {
    if (!pinsVisible || components.length === 0 || livePins.length >= components.length) return;
    if (typeof MutationObserver === 'undefined' || !doc.body) return;
    let raf = 0;
    const obs = new MutationObserver((records) => {
      if (!records.some(r => !(r.target instanceof Element && r.target.closest('[data-luci-ui]')))) return;
      if (raf) return;
      raf = win.requestAnimationFrame(() => {
        raf = 0;
        setLayoutTick(t => t + 1);
      });
    });
    obs.observe(doc.body, { childList: true, subtree: true });
    return () => {
      if (raf) win.cancelAnimationFrame(raf);
      obs.disconnect();
    };
  }, [doc, win, pinsVisible, components.length, livePins.length]);
  const selectedPin = selectedPinId ? pinById.get(selectedPinId) ?? null : null;
  const changesHighlightRects = useMemo(() => {
    void layoutTick;
    if (changesHighlightSelectors.length === 0) return [];
    const rects: DOMRect[] = [];
    for (const sel of changesHighlightSelectors) {
      const el = findLiveElement(doc, sel);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) rects.push(rect);
    }
    return rects;
  }, [doc, changesHighlightSelectors, layoutTick]);
  const pinHighlight = (hoveredId ? pinById.get(hoveredId) : null) ?? selectedPin ?? null;
  const activeHighlightRects = pinHighlight ? [pinHighlight.rect] : changesHighlightRects;

  const prefersReducedMotion = (): boolean => {
    try {
      return Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  };

  const clearPeek = () => {
    for (const handle of peekRestoreRef.current) {
      restorePeek(handle);
    }
    peekRestoreRef.current = [];
    setActivePeekRowId(null);
  };

  useEffect(() => () => clearPeek(), []);

  useEffect(() => {
    setExpandedGroups({});
  }, [blink?.classification]);

  useEffect(() => {
    if (!open) {
      clearPeek();
      setChangesHighlightSelectors([]);
    }
  }, [open]);

  /** Once the scroll has settled: the panel moves to the other side if it covers this element's pin there. */
  const uncover = (el: Element) => {
    clearPanelRef.current();
    let frame = 0, still = 0, last = '';
    clearPanelRef.current = () => win.cancelAnimationFrame(frame);
    const step = () => {
      const r = el.getBoundingClientRect();
      const now = `${r.left} ${r.top}`;
      still = now === last ? still + 1 : 0;
      last = now;
      if (still < 6) { frame = win.requestAnimationFrame(step); return; }
      const panel = panelRef.current?.getBoundingClientRect();
      if (!panel) return;
      // Its pin, or the element itself when it has none
      const id = components.find(c => findLiveElement(doc, c.selector) === el)?.id;
      const pin = Array.from((panelRef.current!.getRootNode() as ShadowRoot).querySelectorAll('[data-part="on-spec-pin"]')).find(p => p.getAttribute('data-component-id') === id);
      const target = pin?.getBoundingClientRect() ?? r;
      const covered = (left: number) => target.bottom <= panel.top || target.top >= panel.bottom ? 0
        : Math.max(0, Math.min(target.right, left + panel.width) - Math.max(target.left, left));
      const here = covered(panel.left);
      if (here > 0 && covered(win.innerWidth - panel.right) < here) setPanelAway(away => !away);
    };
    frame = win.requestAnimationFrame(step);
  };

  const showElementsOnPage = (selectors: readonly string[]) => {
    const valid = selectors.filter(Boolean);
    if (valid.length === 0) return;
    setHoveredId(null);
    setSelectedPinId(null);
    setChangesHighlightSelectors(valid);
    const firstEl = valid.map(sel => findLiveElement(doc, sel)).find((el): el is Element => el !== null);
    if (firstEl) {
      try {
        (firstEl as HTMLElement).scrollIntoView?.({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'center'
        });
      } catch {
        // ignore scrollIntoView errors
      }
      setLayoutTick(t => t + 1);
      uncover(firstEl);
    }
  };

  const showElementOnPage = (selector: string) => {
    if (!selector) return;
    showElementsOnPage([selector]);
  };

  const toggleGroupPeek = (
    rowId: string,
    targets: ReadonlyArray<{ selector: string; structuralKey: string }>
  ) => {
    const wasSame = activePeekRowId === rowId;
    clearPeek();
    if (wasSame) return;
    const handles: PeekRestore[] = [];
    const highlighted: string[] = [];
    let scrolled = false;
    for (const target of targets) {
      const el = findLiveElement(doc, target.selector);
      if (!el) continue;
      highlighted.push(target.selector);
      if (!scrolled) {
        scrolled = true;
        try {
          (el as HTMLElement).scrollIntoView?.({
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            block: 'nearest'
          });
        } catch {
          // ignore
        }
      }
      const styles = blink?.peekStylesByKey?.[target.structuralKey];
      if (styles && Object.keys(styles).length > 0) {
        const handle = applyBeforePeek(el, styles);
        if (handle) handles.push(handle);
      }
    }
    peekRestoreRef.current = handles;
    if (highlighted.length > 0) {
      setChangesHighlightSelectors(highlighted);
      setLayoutTick(t => t + 1);
    }
    setActivePeekRowId(rowId);
  };

  const toggleRowPeek = (rowId: string, selector: string, structuralKey: string) => {
    toggleGroupPeek(rowId, [{ selector, structuralKey }]);
  };

  const handleKeepChanges = async () => {
    if (!callbacks.onKeepChanges || keepBusy) return;
    clearPeek();
    setChangesHighlightSelectors([]);
    setKeepBusy(true);
    setErrorMsg(null);
    try {
      await callbacks.onKeepChanges();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setKeepBusy(false);
    }
  };

  const handlePushBack = async (request: PushBackRequest) => {
    if (!callbacks.onPushBack || pushingBack.current.has(request.changeId)) return;
    pushingBack.current.add(request.changeId);
    // The page shows how it is now, not the peek's "before", while its elements are described
    clearPeek();
    setPushBacks(prev => ({ ...prev, [request.changeId]: { state: 'sending' } }));
    const outcome = await callbacks.onPushBack(request);
    pushingBack.current.delete(request.changeId);
    setPushBacks(prev => ({ ...prev, [request.changeId]: outcome }));
  };

  const withRoleCheck = async (label: string, run: (role: ReviewerRole) => Promise<void>) => {
    dismissRemovedUndo();
    if (!profile.saved) {
      setPendingRole({ label, run });
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await run(profile.role);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmRoleAndContinue = async () => {
    if (!pendingRole) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await callbacks.onSaveRole(chosenRole);
      const action = pendingRole;
      setPendingRole(null);
      await action.run(chosenRole);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => () => {
    if (checkDoneTimerRef.current) clearTimeout(checkDoneTimerRef.current);
    if (addedUndoTimerRef.current) clearTimeout(addedUndoTimerRef.current);
  }, []);

  const dismissRemovedUndo = () => {
    setRemovedUndo(null);
  };

  const showRuleRemovedUndo = (undo: OnSpecRemovedRuleUndo) => {
    setRemovedUndo(undo);
  };

  const matchesRemovedUndo = (comp: SpecComponent) => Boolean(
    removedUndo && (
      removedUndo.componentId
        ? removedUndo.componentId === comp.id
        : Boolean(removedUndo.selector && removedUndo.selector === comp.selector)
    )
  );

  const undoRemovedRule = async () => {
    if (!removedUndo || !callbacks.onRestoreRule) return;
    const target = removedUndo;
    dismissRemovedUndo();
    setBusy(true);
    setErrorMsg(null);
    try {
      await callbacks.onRestoreRule(target);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /** Pale red bar after Remove rule: Rule removed on the left; Add a new rule, Undo and close on the right (Lucas, 11 Dec). */
  const renderRemovedUndoBanner = (comp: SpecComponent) => (
    removedUndo ? (
      <div class="status-msg danger os-status-banner" data-part="rule-removed-undo" role="status">
        <div class="os-on-spec-line">
          <Icon icon={IconInfo} size="compact" />
          <span class="status-detail"><strong>Rule removed</strong></span>
        </div>
        <div class="os-actions">
          <button
            type="button"
            class="btn-link btn-sm"
            data-action="add-new-rule"
            data-tip="Capture this component right now as a saved rule in .luci/design/"
            data-tip-pos="above"
            disabled={busy}
            onClick={() => void addRuleFor(comp)}
          >
            Add a new rule
          </button>
          <button
            type="button"
            class="btn-link btn-sm"
            data-action="undo-removed-rule"
            disabled={busy || !callbacks.onRestoreRule}
            onClick={() => void undoRemovedRule()}
          >
            Undo
          </button>
          <button
            type="button"
            class="btn-ghost btn-sm btn-icon"
            data-action="dismiss-removed-undo"
            aria-label="Dismiss"
            data-tip="Dismiss"
            data-tip-pos="above"
            onClick={dismissRemovedUndo}
          >
            <Icon icon={IconClose} size="compact" />
          </button>
        </div>
      </div>
    ) : null
  );

  const showRuleAddedUndo = (id: string, selector: string, ruleFile: string) => {
    if (addedUndoTimerRef.current) clearTimeout(addedUndoTimerRef.current);
    setAddedUndo({ id, selector, ruleFile });
    addedUndoTimerRef.current = setTimeout(() => {
      addedUndoTimerRef.current = null;
      setAddedUndo(null);
    }, 10_000);
  };

  /** Save the component as it looks now as a new rule, then show Rule added · Undo in its card. */
  const addRuleFor = async (comp: SpecComponent) => {
    dismissRemovedUndo();
    setBusy(true);
    setErrorMsg(null);
    try {
      const added = await callbacks.onAddRule({ component: comp });
      const addedRuleFile = added && typeof added === 'object' && 'ruleFile' in added
        ? added.ruleFile
        : (store.get().data.state.components.find(c => c.id === comp.id || c.selector === comp.selector)?.ruleFile ?? null);
      if (addedRuleFile) showRuleAddedUndo(comp.id, comp.selector, addedRuleFile);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const matchesAddedUndo = (comp: SpecComponent) => Boolean(
    addedUndo && (addedUndo.id === comp.id || addedUndo.selector === comp.selector)
  );

  const undoAddedRule = async () => {
    if (!addedUndo || !callbacks.onRemoveRule) return;
    dismissRemovedUndo();
    if (addedUndoTimerRef.current) {
      clearTimeout(addedUndoTimerRef.current);
      addedUndoTimerRef.current = null;
    }
    const target = addedUndo;
    setAddedUndo(null);
    setBusy(true);
    setErrorMsg(null);
    try {
      await callbacks.onRemoveRule({ ruleFile: target.ruleFile, selector: target.selector });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const renderAddedUndoBanner = () => (
    addedUndo ? (
      <div class="confirm-card" data-part="rule-added-undo" role="status">
        <div class="os-on-spec-line">
          <span class="os-sub"><strong>Rule added</strong></span>
          <button
            type="button"
            class="btn-ghost btn-sm"
            data-action="undo-added-rule"
            disabled={busy || !callbacks.onRemoveRule}
            onClick={() => void undoAddedRule()}
          >
            Undo
          </button>
        </div>
      </div>
    ) : null
  );

  const runCheckNow = async () => {
    if (busy || checkState === 'checking' || checkState === 'cooldown') return;
    dismissRemovedUndo();
    if (checkDoneTimerRef.current) {
      clearTimeout(checkDoneTimerRef.current);
      checkDoneTimerRef.current = null;
    }
    setBusy(true);
    setCheckState('checking');
    setErrorMsg(null);
    const backToIdle = () => {
      checkDoneTimerRef.current = setTimeout(() => {
        checkDoneTimerRef.current = null;
        setCheckState('idle');
      }, 3000);
    };
    try {
      await Promise.all([
        callbacks.onCheckNow(),
        new Promise<void>(resolve => setTimeout(resolve, 260))
      ]);
      setCheckState('done');
      checkDoneTimerRef.current = setTimeout(() => {
        setCheckState('cooldown');
        backToIdle();
      }, 2000);
    } catch (err) {
      setCheckState('failed');
      setErrorMsg(err instanceof Error ? err.message : String(err));
      backToIdle();
    } finally {
      setBusy(false);
    }
  };

  const copyReport = async () => {
    dismissRemovedUndo();
    const md = report || formatSpecReport(state, rulesMeta);
    try {
      await win.navigator.clipboard?.writeText(md);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMsg('Could not copy to clipboard.');
    }
  };

  const locateComponent = (comp: SpecComponent) => {
    const el = findLiveElement(doc, comp.selector);
    setPinsVisible(true);
    if (el) {
      try { (el as HTMLElement).scrollIntoView?.({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
    }
    setLayoutTick(t => t + 1);
    setOpen(false);
    setSelectedPinId(comp.id);
  };

  const renderRolePrompt = () => (
    pendingRole ? (
      <div class="os-role-prompt" data-part="role-prompt">
        <strong>Choose your role once</strong>
        <p class="os-sub">Saved locally in <code>~/.luci/profile.json</code> (roles only, never personal names). Used when you Excuse or Update a rule.</p>
        <div class="os-role-choices" role="radiogroup" aria-label="Your role">
          {REVIEWER_ROLES.map(r => (
            <button
              key={r}
              type="button"
              class={`btn btn-sm ${chosenRole === r ? 'btn-primary' : 'btn-secondary'}`}
              data-role-choice={r}
              aria-pressed={chosenRole === r}
              onClick={() => setChosenRole(r)}
            >
              {r}
            </button>
          ))}
        </div>
        <div class="os-actions">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-action="role-confirm"
            disabled={busy}
            onClick={() => void confirmRoleAndContinue()}
          >
            Save role and continue
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onClick={() => setPendingRole(null)}
          >
            Cancel
          </button>
        </div>
      </div>
    ) : null
  );

  const openAction = (next: { id: string; kind: 'excuse' | 'update' | 'send-back' | 'remove' | 'choose-figma-rule' }) => {
    dismissRemovedUndo();
    setActiveAction(next);
  };

  const startChangeMatchPicker = (candidate: FigmaMatchedRuleView) => {
    if (!callbacks.onStartFigmaPicker || !callbacks.onChangeFigmaMatch) return;
    dismissRemovedUndo();
    const role = profile.role;
    const hint = figma?.layerSizes?.[candidate.layerKey];
    const label = hint?.label ?? candidate.label;
    const sizes = hint?.sizes ?? [];
    setSelectedPinId(null);
    setPointingMatch({ label });
    callbacks.onStartFigmaPicker?.({
      label,
      sizes,
      onConfirm: async (selector, match) => {
        setPointingMatch(null);
        setBusy(true);
        setErrorMsg(null);
        try {
          const sel = match?.selector || selector || undefined;
          const comp = match?.component || undefined;
          await callbacks.onChangeFigmaMatch?.({
            layerKey: candidate.layerKey,
            ...(comp ? { component: comp } : {}),
            ...(sel ? { selector: sel } : {}),
            role
          });
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      },
      onCancel: () => setPointingMatch(null)
    });
  };

  const renderComponentBody = (comp: SpecComponent, snippet: string, mode: 'list' | 'popover') => {
    const ruleKey = comp.ruleFile ? normalizeRuleKey(comp.ruleFile) : null;
    const meta = ruleKey ? rulesMeta[ruleKey] ?? null : null;
    const figmaMatched = ruleKey ? figma?.status.matchedRules.find(m => normalizeRuleKey(m.ruleFile) === ruleKey) ?? null : null;
    const candidateRuleKey = comp.matchedRuleFile ? normalizeRuleKey(comp.matchedRuleFile) : null;
    const isAmbiguous = comp.state === 'no-rule' && comp.reason === 'ambiguous-rule';
    const hasWaitingFigmaQuestions = (figma?.questions.length ?? 0) > 0;
    const normLabel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const compNorm = normLabel(comp.name);
    const figmaRules = figma?.status.matchedRules ?? [];
    const figmaCandidate = !figmaMatched && figma
      ? figmaRules.find(
          m => (candidateRuleKey && normalizeRuleKey(m.ruleFile) === candidateRuleKey) || (Boolean(m.selector) && m.selector === comp.selector)
        ) ?? (isAmbiguous
          ? figmaRules.find(
              m => normLabel(m.component ?? '') === compNorm || normLabel(m.label) === compNorm
            ) ?? null
          : null)
      : null;
    const pendingNeedsMatch = figma?.pendingDiff?.items.filter(i => i.decision === 'pending' && i.group === 'needs-match') ?? [];
    const waitingFigmaRule = figmaCandidate && (figmaCandidate.status === 'orphaned' || figmaCandidate.status === 'unmatched')
      ? figmaCandidate
      : figmaRules.find(m =>
          (m.status === 'orphaned' || m.status === 'unmatched') && (
            (candidateRuleKey && normalizeRuleKey(m.ruleFile) === candidateRuleKey) ||
            (Boolean(m.selector) && m.selector === comp.selector) ||
            (compNorm.length > 0 && (normLabel(m.component ?? '') === compNorm || normLabel(m.label) === compNorm))
          )
        ) ?? null;
    const isWidthNotChecked = comp.reason === 'width-not-checked';
    const isPlainNoRule = comp.state === 'no-rule' && !isWidthNotChecked;
    const isLowConfidenceFigma = comp.state === 'no-rule' && comp.reason === 'low-confidence-match' && figmaCandidate !== null;
    const waitingLayerKey = waitingFigmaRule?.layerKey ?? null;
    const figmaLayerIsMatched = figmaCandidate !== null && figmaCandidate.status === 'matched';
    const hasRowWaitingFigma = Boolean(
      waitingFigmaRule ||
      (!figmaLayerIsMatched && (
        pendingNeedsMatch.some(i =>
          (i.ruleFile && candidateRuleKey && normalizeRuleKey(i.ruleFile) === candidateRuleKey) ||
          (compNorm.length >= 3 && normLabel(i.title.replace(/^Needs a match:\s*/i, '')) === compNorm)
        ) ||
        (figma?.questions ?? []).some(q =>
          (waitingLayerKey && q.targetId.split(',').includes(waitingLayerKey)) ||
          (compNorm.length >= 3 && normLabel(q.prompt).includes(compNorm))
        )
      ))
    );
    const showOpenFigmaQuestions = comp.state === 'no-rule' && !isLowConfidenceFigma && (hasRowWaitingFigma || (isAmbiguous && hasWaitingFigmaQuestions));
    const noRuleReasonText = comp.note
      || (comp.reason && comp.reason !== 'excused' ? SPEC_REASON_MESSAGES[comp.reason] : 'No saved rule matches this component.');
    const challenge = getRuleChallengeStatus(meta);
    const isWhyOpen = whyOpenId === comp.id;
    const isEditingThis = activeAction?.id === comp.id;
    const title = componentTitle(comp.name, snippet);
    const hasLiveEl = pinById.has(comp.id);
    const showNoRuleActions = isPlainNoRule && (showOpenFigmaQuestions || isAmbiguous || (isLowConfidenceFigma && Boolean(figmaCandidate)) || !matchesRemovedUndo(comp));
    const showDriftActions = comp.state === 'drift';
    const showRuledActions = (comp.state === 'on-spec' || comp.state === 'excused' || isWidthNotChecked) && Boolean(comp.ruleFile);
    const hasCardActions = showDriftActions || showRuledActions || showNoRuleActions;

    const renderRuleButtons = () => {
      const showWhyTip = comp.state === 'on-spec' || comp.state === 'drift';
      return (
        <>
          <button
            type="button"
            class="btn-ghost btn-sm"
            data-action="why-rule"
            {...(showWhyTip ? {
              'data-tip': 'Inspect where this saved rule came from and its decision history',
              'data-tip-pos': 'above',
              'data-tip-align': 'right'
            } : {})}
            aria-expanded={isWhyOpen}
            onClick={() => {
              dismissRemovedUndo();
              setWhyOpenId(isWhyOpen ? null : comp.id);
            }}
          >
            Why this rule?
          </button>
          {callbacks.onRemoveRule && (
            <button
              type="button"
              class="btn-danger-text btn-sm"
              data-action="remove-rule-open"
              data-tip="Delete this rule file and its history entry"
              data-tip-pos="above"
              data-tip-align="right"
              disabled={busy}
              onClick={() => openAction({ id: comp.id, kind: 'remove' })}
            >
              Remove rule
            </button>
          )}
        </>
      );
    };

    return (
      <>
        <div class="os-row-top">
          <div class="os-comp-meta">
            {mode === 'list' && hasLiveEl ? (
              <button
                type="button"
                class="os-comp-link"
                data-action="locate-component"
                data-tip={`Show on page (${comp.selector})`}
                data-tip-pos="above"
                data-tip-align="left"
                onClick={() => locateComponent(comp)}
              >
                <span class="os-comp-name">{title}</span>
              </button>
            ) : (
              <div class="os-comp-heading" data-tip={comp.selector} data-tip-align="left">
                <span class="os-comp-name">{title}</span>
              </div>
            )}
          </div>
          {mode === 'popover' && (
            <button
              type="button"
              class="btn-ghost btn-sm btn-icon"
              data-action="close-popover"
              aria-label="Close component check"
              onClick={() => setSelectedPinId(null)}
            >
              <Icon icon={IconClose} size="compact" />
            </button>
          )}
        </div>

        <div class="os-card-badges" data-part="on-spec-badges">
          {meta?.origin === 'figma' && (
            <Badge class="fg-chip" data-kind="imported">
              <Icon icon={IconImport} size="compact" />
              <span>Imported from Figma</span>
            </Badge>
          )}
          {figmaMatched && figmaMatched.overrides.length > 0 && (
            <Badge brand class="fg-chip" data-kind="local-override">
              <Icon icon={IconLocalOverride} size="compact" />
              <span>Local override</span>
            </Badge>
          )}
          <Badge class="os-badge" data-part="on-spec-state" data-state={comp.state}>
            <StateIcon state={comp.state} earned={earnedIds.has(comp.id)} />
            <span>{badgeLabel(comp)}</span>
          </Badge>
        </div>

        <hr class="os-group-divider" />

        {comp.state === 'on-spec' && (
          <>
            <p class="os-sub">{SPEC_MATCHES_PHRASE}</p>
            {comp.variant && <p class="os-sub" data-part="variant-checked-as">Checked as {comp.variant}</p>}
            {comp.widthsChecked.length > 0 && (
              <p class="os-sub" data-part="widths-checked">Checked at {comp.widthsChecked.map(w => `${w}px`).join(', ')}</p>
            )}
            {comp.note && <p class="os-sub" data-part="width-not-checked-note">{comp.note}</p>}
          </>
        )}

        {comp.state === 'drift' && (
          <>
            {comp.variant && <p class="os-sub" data-part="variant-checked-as">Checked as {comp.variant}</p>}
            {comp.widthsChecked.length > 0 && (
              <p class="os-sub" data-part="widths-checked">Checked at {comp.widthsChecked.map(w => `${w}px`).join(', ')}</p>
            )}
            {comp.needsHuman && (
              <p class="os-sub" data-part="needs-human-note">
                <strong>Needs you</strong>: 2 automatic fix rounds reached. Choose Excuse, Update rule, or Send back.
              </p>
            )}
            {comp.differences.length > 0 && (
              <ul class="os-diffs">
                {comp.differences.slice(0, 4).map((d, i) => (
                  <li key={i}>{formatDriftDetail(d)}</li>
                ))}
                {comp.differences.length > 4 && (
                  <li>+{comp.differences.length - 4} more differences</li>
                )}
              </ul>
            )}
            {comp.note && <p class="os-sub" data-part="width-not-checked-note">{comp.note}</p>}
          </>
        )}

        {comp.state === 'excused' && (
          <>
            <p class="os-sub" data-part="excuse-reason">
              {comp.excuse ? `${comp.excuse.reason} (${comp.excuse.role}, ${comp.excuse.at.slice(0, 10)})` : 'Excused'}
            </p>
            {comp.variant && <p class="os-sub" data-part="variant-checked-as">Checked as {comp.variant}</p>}
            {comp.widthsChecked.length > 0 && (
              <p class="os-sub" data-part="widths-checked">Checked at {comp.widthsChecked.map(w => `${w}px`).join(', ')}</p>
            )}
            {comp.note && <p class="os-sub" data-part="width-not-checked-note">{comp.note}</p>}
          </>
        )}

        {isWidthNotChecked && (
          <p class="os-sub" data-part="width-not-checked-note">
            {comp.note || formatWidthNotCheckedNote(state.widths)}
          </p>
        )}

        {isPlainNoRule && <p class="os-sub" data-part="no-rule-reason">{noRuleReasonText}</p>}

        {/* Rule added · Undo sits in its own card, between the card's content and its rule actions (Lucas, 11 Dec) */}
        {matchesAddedUndo(comp) && renderAddedUndoBanner()}

        {challenge.challenged && challenge.message && comp.ruleFile && (
          <div class="os-challenge" data-part="challenge-banner">
            <span>{challenge.message}</span>
            <div class="os-actions">
              <button
                type="button"
                class="btn-secondary btn-sm"
                data-action="challenge-update-rule"
                data-tip="Replace the saved rule with this component's current live styles"
                data-tip-pos="above"
                data-tip-align="left"
                onClick={() => {
                  setOverrideMode(false);
                  openAction({ id: comp.id, kind: 'update' });
                }}
              >
                Update rule
              </button>
              <button
                type="button"
                class="btn-ghost btn-sm"
                data-action="mark-reviewed"
                data-tip="Confirm the saved rule is still right and clear this challenge banner"
                data-tip-pos="above"
                disabled={busy}
                onClick={() => void withRoleCheck('Keep as is (reviewed)', async (role) => {
                  await callbacks.onMarkReviewed({ ruleFile: comp.ruleFile!, role });
                })}
              >
                Keep as is (reviewed)
              </button>
            </div>
          </div>
        )}

        {isWhyOpen && comp.ruleFile && (
          <div class="confirm-card os-why" data-part="why-rule-card">
            <strong>Why this rule? (Saved history)</strong>
            <span>Rule file: <code>{comp.ruleFile}</code></span>
            <span class="os-comp-sel">Selector: <code>{comp.selector}</code></span>
            {meta ? (
              <>
                <span>Origin: {formatRuleOrigin(meta)}</span>
                {meta.originDetail && meta.origin === 'figma' && (
                  <span>Figma link: <code>{meta.originDetail}</code></span>
                )}
                <span>Originally confirmed by: {meta.confirmedByRole} on {meta.confirmedAt.slice(0, 10)}</span>
                {figmaMatched && figmaMatched.overrides.length > 0 && (
                  <div class="fg-overrides-list">
                    {figmaMatched.overrides.map((ov, idx) => (
                      <div key={idx} class="fg-override-item">
                        <Badge brand class="fg-chip" data-kind="local-override">
                          <Icon icon={IconLocalOverride} size="compact" />
                          <span>Local override</span>
                        </Badge>
                        <span>{ov.part} {ov.property}: <code>{ov.localValue}</code> (Figma: <code>{ov.figmaValue}</code>) - {ov.reason}</span>
                      </div>
                    ))}
                  </div>
                )}
                {meta.history.length > 0 && (
                  <ul class="os-history">
                    {meta.history.slice(-8).map((entry, idx) => (
                      <li key={idx}>
                        <strong>{entry.kind}</strong> ({entry.role}, {entry.at.slice(0, 10)})
                        {entry.reason ? `: ${entry.reason}` : entry.note ? `: ${entry.note}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <span>Origin: Saved in .luci/design/</span>
            )}
            <span class="os-comp-sel">Your current role: {profile.role} (used for new decisions)</span>
          </div>
        )}

        {matchesRemovedUndo(comp) && renderRemovedUndoBanner(comp)}

        {isEditingThis && activeAction?.kind === 'choose-figma-rule' && figmaRules.length > 0 && (
          <div class="confirm-card" data-part="choose-figma-rule-box">
            <p class="os-sub">Match to which Figma rule?</p>
            <div class="os-choice-list" role="radiogroup" aria-label="Figma rules">
              {figmaRules.map(rule => (
                <label key={rule.layerKey} class="os-radio-choice">
                  <input
                    type="radio"
                    name={`choose-figma-rule-${mode}-${comp.id}`}
                    value={rule.layerKey}
                    data-part="choose-figma-rule-option"
                    checked={chosenFigmaLayerKey === rule.layerKey}
                    onChange={() => setChosenFigmaLayerKey(rule.layerKey)}
                  />
                  <span>{(rule.component && rule.component.trim()) || rule.label.trim()}</span>
                </label>
              ))}
            </div>
            <div class="os-actions">
              <button
                type="button"
                class="btn-primary btn-sm"
                data-action="choose-figma-rule-confirm"
                disabled={busy || !chosenFigmaLayerKey}
                onClick={() => {
                  const chosen = figmaRules.find(r => r.layerKey === chosenFigmaLayerKey);
                  if (!chosen) return;
                  setActiveAction(null);
                  setChosenFigmaLayerKey('');
                  startChangeMatchPicker(chosen);
                }}
              >
                Point at it
              </button>
              <button
                type="button"
                class="btn-ghost btn-sm"
                onClick={() => {
                  setActiveAction(null);
                  setChosenFigmaLayerKey('');
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isEditingThis && activeAction?.kind === 'excuse' && (
          <div class="confirm-card" data-part="excuse-box">
            <label class="os-sub" for={`excuse-${mode}-${comp.id}`}>Reason (required)</label>
            <input
              id={`excuse-${mode}-${comp.id}`}
              type="text"
              data-part="excuse-input"
              placeholder="Why is this difference intentional?"
              value={excuseReason}
              onInput={(e: Event) => setExcuseReason((e.currentTarget as HTMLInputElement).value)}
            />
            <div class="os-actions">
              <button
                type="button"
                class="btn-primary btn-sm"
                data-action="excuse-confirm"
                disabled={busy || excuseReason.trim().length === 0}
                onClick={() => void withRoleCheck('Excuse', async (role) => {
                  await callbacks.onExcuse({ componentId: comp.id, reason: excuseReason.trim(), role });
                  setActiveAction(null);
                  setExcuseReason('');
                })}
              >
                Save excuse
              </button>
              <button type="button" class="btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {isEditingThis && activeAction?.kind === 'update' && comp.ruleFile && (
          meta?.origin === 'figma' ? (
            <div class="confirm-card" data-part="figma-update-dialog">
              <p class="os-sub">This rule comes from Figma. Update it in Figma, then re-import.</p>
              {!overrideMode ? (
                <div class="os-actions">
                  {meta.originDetail && (
                    <button
                      type="button"
                      class="btn-secondary btn-sm"
                      data-action="copy-figma-link"
                      onClick={() => {
                        void win.navigator?.clipboard?.writeText(meta.originDetail!);
                        setCopiedFigmaLink(true);
                      }}
                    >
                      {copiedFigmaLink ? 'Copied Figma link' : 'Copy Figma link'}
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn-primary btn-sm"
                    data-action="keep-local-override-open"
                    disabled={!callbacks.onOverrideFigmaRule}
                    onClick={() => setOverrideMode(true)}
                  >
                    Keep local override
                  </button>
                  <button type="button" class="btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <label class="os-sub" for={`ov-val-${mode}-${comp.id}`}>Local value ({overridePart} {overrideProp})</label>
                  <input
                    id={`ov-val-${mode}-${comp.id}`}
                    type="text"
                    data-part="local-override-value-input"
                    placeholder="e.g. 16px"
                    value={overrideVal}
                    onInput={(e: Event) => setOverrideVal((e.currentTarget as HTMLInputElement).value)}
                  />
                  <label class="os-sub" for={`ov-reason-${mode}-${comp.id}`}>Reason for local override (required)</label>
                  <input
                    id={`ov-reason-${mode}-${comp.id}`}
                    type="text"
                    data-part="local-override-reason-input"
                    placeholder="Why keep this local value instead of Figma?"
                    value={overrideReason}
                    onInput={(e: Event) => setOverrideReason((e.currentTarget as HTMLInputElement).value)}
                  />
                  <div class="os-actions">
                    <button
                      type="button"
                      class="btn-primary btn-sm"
                      data-action="keep-local-override-confirm"
                      disabled={busy || !callbacks.onOverrideFigmaRule || !overrideVal.trim() || !overrideReason.trim()}
                      onClick={() => void withRoleCheck('Keep local override', async (role) => {
                        await callbacks.onOverrideFigmaRule?.({
                          ruleFile: comp.ruleFile!,
                          part: overridePart.trim() || 'container',
                          property: overrideProp.trim() || 'padding',
                          localValue: overrideVal.trim(),
                          reason: overrideReason.trim(),
                          role
                        });
                        setOverrideMode(false);
                        setActiveAction(null);
                      })}
                    >
                      Keep local override
                    </button>
                    <button type="button" class="btn-ghost btn-sm" onClick={() => { setOverrideMode(false); setActiveAction(null); }}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div class="confirm-card" data-part="update-rule-confirm-box">
              <p class="os-sub">Save the current build as the rule for <strong>{comp.name}</strong>? This updates <code>{comp.ruleFile}</code>.</p>
              <div class="os-actions">
                <button
                  type="button"
                  class="btn-primary btn-sm"
                  data-action="update-rule-confirm"
                  disabled={busy}
                  onClick={() => void withRoleCheck('Update rule', async (role) => {
                    await callbacks.onUpdateRule({
                      componentId: comp.id,
                      ruleFile: comp.ruleFile!,
                      selector: comp.selector,
                      role
                    });
                    setActiveAction(null);
                  })}
                >
                  Confirm update
                </button>
                <button type="button" class="btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )
        )}

        {isEditingThis && activeAction?.kind === 'send-back' && (
          <div class="confirm-card" data-part="send-back-box">
            <label class="os-sub" for={`sendback-${mode}-${comp.id}`}>Note for your agent (optional)</label>
            <input
              id={`sendback-${mode}-${comp.id}`}
              type="text"
              data-part="send-back-input"
              placeholder="e.g. Use the 16px token from our spacing scale"
              value={sendBackNote}
              onInput={(e: Event) => setSendBackNote((e.currentTarget as HTMLInputElement).value)}
            />
            <div class="os-actions">
              <button
                type="button"
                class="btn-primary btn-sm"
                data-action="send-back-confirm"
                disabled={busy}
                onClick={async () => {
                  dismissRemovedUndo();
                  setBusy(true);
                  setErrorMsg(null);
                  try {
                    await callbacks.onSendBack({
                      componentId: comp.id,
                      ...(sendBackNote.trim() ? { note: sendBackNote.trim() } : {}),
                      role: profile.role
                    });
                    setActiveAction(null);
                    setSendBackNote('');
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Send to agent
              </button>
              <button type="button" class="btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {isEditingThis && activeAction?.kind === 'remove' && comp.ruleFile && (
          <div class="confirm-card" data-part="remove-rule-confirm-box">
            <p class="os-sub">
              Remove this rule? Luci stops checking <strong>{comp.name}</strong> against it.
            </p>
            <div class="os-actions">
              <button
                type="button"
                class="btn-danger btn-sm"
                data-action="remove-rule-confirm"
                disabled={busy}
                onClick={async () => {
                  dismissRemovedUndo();
                  setBusy(true);
                  setErrorMsg(null);
                  try {
                    const res = await callbacks.onRemoveRule?.({ ruleFile: comp.ruleFile!, selector: comp.selector });
                    setActiveAction(null);
                    if (res?.undo?.markdown) {
                      showRuleRemovedUndo({
                        ...res.undo,
                        ...(comp.selector ? { selector: comp.selector } : {}),
                        componentId: comp.id
                      });
                    }
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Remove
              </button>
              <button type="button" class="btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {hasCardActions && (
          <>
            <hr class="os-group-divider" />
            {showDriftActions && (
              <>
                <div class="os-group-actions" data-part="decision-bar">
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-action="excuse-open"
                    data-tip="Allow this drift with a required reason (records your role and clears the gate for this item)"
                    data-tip-pos="above"
                    data-tip-align={comp.ruleFile ? 'left' : 'right'}
                    onClick={() => {
                      openAction({ id: comp.id, kind: 'excuse' });
                      setExcuseReason('');
                    }}
                  >
                    Excuse
                  </button>
                  {comp.ruleFile && (
                    <button
                      type="button"
                      class="btn-secondary btn-sm"
                      data-action="update-rule-open"
                      data-tip="Replace the saved .design.md rule with this component's current live styles"
                      data-tip-pos="above"
                      data-tip-align="right"
                      onClick={() => {
                        const firstDiff = comp.differences[0];
                        setOverrideMode(false);
                        setCopiedFigmaLink(false);
                        setOverridePart(firstDiff?.part || 'container');
                        setOverrideProp(firstDiff?.property || 'padding');
                        setOverrideVal(firstDiff?.actual || '');
                        setOverrideReason('');
                        openAction({ id: comp.id, kind: 'update' });
                      }}
                    >
                      Update rule
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-action="send-back-open"
                    data-tip="Queue a Feedback fix note for your agent and reset its 2 automatic fix rounds"
                    data-tip-pos="above"
                    data-tip-align="right"
                    onClick={() => {
                      openAction({ id: comp.id, kind: 'send-back' });
                      setSendBackNote('');
                    }}
                  >
                    Send back
                  </button>
                </div>
                {comp.ruleFile && (
                  <div class="os-group-actions">
                    {renderRuleButtons()}
                  </div>
                )}
              </>
            )}

            {!showDriftActions && showRuledActions && (
              <div class="os-group-actions">
                {renderRuleButtons()}
              </div>
            )}

            {/* While Rule removed shows, its Add a new rule stands in for Add a rule?, so the card hides its own. */}
            {showNoRuleActions && (
              <div class="os-group-actions">
                {showOpenFigmaQuestions ? (
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-with-ico"
                    data-action="open-figma-questions"
                    disabled={busy}
                    onClick={() => {
                      dismissRemovedUndo();
                      setSelectedPinId(null);
                      setOpen(true);
                      setPanelTab('figma');
                    }}
                  >
                    <Icon icon={IconFigmaDiff} size="compact" />
                    <span>Open Figma questions</span>
                  </button>
                ) : isAmbiguous ? (
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-with-ico"
                    data-action="change-figma-match"
                    {...(figmaCandidate ? { 'data-layer-key': figmaCandidate.layerKey } : {})}
                    disabled={busy || (!figmaCandidate && figmaRules.length === 0) || !callbacks.onStartFigmaPicker || !callbacks.onChangeFigmaMatch}
                    onClick={() => {
                      if (figmaCandidate) {
                        startChangeMatchPicker(figmaCandidate);
                      } else if (figmaRules.length > 0) {
                        setChosenFigmaLayerKey('');
                        openAction({ id: comp.id, kind: 'choose-figma-rule' });
                      }
                    }}
                  >
                    <Icon icon={IconSelect} size="compact" />
                    <span>Change match</span>
                  </button>
                ) : isLowConfidenceFigma && figmaCandidate ? (
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-with-ico"
                    data-action="change-figma-match"
                    data-layer-key={figmaCandidate.layerKey}
                    data-tip="Pick a different matching element on the page for this Figma layer"
                    data-tip-pos="above"
                    data-tip-align="right"
                    disabled={busy || !callbacks.onStartFigmaPicker || !callbacks.onChangeFigmaMatch}
                    onClick={() => startChangeMatchPicker(figmaCandidate)}
                  >
                    <Icon icon={IconSelect} size="compact" />
                    <span>Change match</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-action="add-rule"
                    data-tip="Capture this component right now as a saved rule in .luci/design/"
                    data-tip-pos="above"
                    data-tip-align="right"
                    disabled={busy}
                    onClick={() => void addRuleFor(comp)}
                  >
                    Add a rule?
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </>
    );
  };

  const summaryText = formatSpecSummary(components);
  const pendingFigmaDiffCount = figma?.pendingDiff?.items.filter(i => i.decision === 'pending').length ?? 0;
  const pendingFigmaQuestionsCount = figma?.questions.length ?? 0;
  const hasFigmaContent = Boolean(figma && (figma.status.layersCount > 0 || pendingFigmaQuestionsCount > 0 || pendingFigmaDiffCount > 0));
  const figmaReviewCount = pendingFigmaDiffCount + pendingFigmaQuestionsCount;
  const blinkEnabled = Boolean(blink?.enabled);
  const blinkResult = blinkEnabled ? blink?.classification ?? null : null;
  const isBlinkPreview = Boolean(blink?.preview) && blinkResult?.summaryLine !== BLINK_TEXT.hooksMissingLead;
  const sideEffectCount = blinkResult?.sideEffects.length ?? 0;
  // Final results only: while the agent still works, only the Changes tab says so ("Preview: ")
  const cleanLine = blinkResult?.summaryLine === BLINK_TEXT.cleanSummary && !isBlinkPreview ? BLINK_TEXT.cleanSummary : undefined;
  const urgentPill = formatUrgentPill({
    components,
    sideEffects: sideEffectCount,
    changesNotChecked: Boolean(blinkResult?.changesNotChecked),
    partlyChecked: Boolean(blinkResult?.partlyChecked),
    figmaQuestions: pendingFigmaQuestionsCount,
    figmaChanges: pendingFigmaDiffCount,
    cleanLine
  });
  const pillLabel = urgentPill.text;
  const needsPersonCount = summarizeSpecCounts(components).needsHuman + sideEffectCount + figmaReviewCount;
  const anyCheckRunning = Boolean(data.checking) || checkState === 'checking';
  useEffect(() => {
    callbacks.onBlinkButton?.({ count: needsPersonCount, checking: anyCheckRunning, open });
  }, [needsPersonCount, anyCheckRunning, open]);
  const showPill = components.length > 0
    || open
    || figmaReviewCount > 0
    || hasFigmaContent
    || cleanLine !== undefined
    || (blinkEnabled && (sideEffectCount > 0 || Boolean(blinkResult?.changesNotChecked) || Boolean(blinkResult?.partlyChecked) || Boolean(blink?.disconnected)));

  // The result pill: shown for a result the person has not opened or dismissed yet
  const [seenResults, setSeenResults] = useState(() => readSeenResults(seenStore));
  const resultKey = useMemo(() => shortHash(JSON.stringify([
    pillLabel,
    components.filter(c => c.state === 'drift').map(c => c.id),
    blinkResult ? [blinkResult.sideEffects, blinkResult.askedFor].map(items => items.map(i => i.structuralKey)) : null,
    blinkResult ? blink?.peekStylesByKey : null,
    figma?.questions,
    figma?.pendingDiff?.items
  ])), [pillLabel, components, blinkResult, blink?.peekStylesByKey, figma]);
  const markResultSeen = () => {
    const next = { ...readSeenResults(seenStore), [page]: resultKey };
    setSeenResults(next);
    try { seenStore?.setItem(SEEN_RESULT_KEY, JSON.stringify(next)); } catch { /* shown again after a reload */ }
  };
  useEffect(() => {
    if (open && seenResults[page] !== resultKey) markResultSeen();
  }, [open, page, resultKey]);
  const checkingPill = data.checking === 'turn' || checkState === 'checking';
  const resultPill = showPill && !open && seenResults[page] !== resultKey
    // A seen result is only known again once the first checks have run
    && !(data.loading && seenResults[page] !== undefined);
  const pillVisible = !data.toolbarClosed && (checkingPill || resultPill);
  const pillRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const height = pillVisible ? pillRef.current?.offsetHeight ?? 0 : 0;
    callbacks.onPillRoom?.(height ? height + PILL_GAP : 0);
  }, [pillVisible, checkingPill, pillLabel]);
  // "Checking…" over the open panel: the panel opens past it, like the toolbar's cards, until it closes
  const [pastPill, setPastPill] = useState(false);
  useLayoutEffect(() => {
    if (!open) { setPastPill(false); setPanelAway(false); return; }
    const pill = pillVisible ? pillRef.current?.getBoundingClientRect() : undefined, panel = panelRef.current?.getBoundingClientRect();
    if (pill && panel && pill.left < panel.right && panel.left < pill.right) setPastPill(true);
  }, [open, pillVisible, panelSide]);

  useEffect(() => {
    if (!blinkEnabled && panelTab === 'changes') {
      setPanelTab('on-spec');
    }
  }, [blinkEnabled, panelTab]);
  /** Open or close the panel, on the tab that has what is most urgent. */
  const togglePanel = () => {
    const nextOpen = !open;
    setSelectedPinId(null);
    if (nextOpen) {
      const pillShowsSideEffects = blinkEnabled && (
        sideEffectCount > 0 || urgentPill.parts.some(p => /side effects?$/.test(p))
      );
      const pillShowsBlinkPart = blinkEnabled && urgentPill.parts.some(
        p => /side effects?$/.test(p) || p === 'Changes not checked' || p === 'Partly checked'
      );
      if (pillShowsSideEffects) {
        setPanelTab('changes');
      } else if (pendingFigmaQuestionsCount > 0) {
        setPanelTab('figma');
      } else if (pillShowsBlinkPart) {
        setPanelTab('changes');
      } else if (components.length === 0) {
        if (hasFigmaContent) {
          setPanelTab('figma');
        } else if (blinkEnabled && Boolean(blinkResult || blink?.disconnected)) {
          setPanelTab('changes');
        } else {
          setPanelTab('on-spec');
        }
      } else {
        setPanelTab('on-spec');
      }
    }
    setOpen(nextOpen);
    if (nextOpen) setPinsVisible(true);
  };
  store.toggle = togglePanel;

  const vw = win.innerWidth || 1280;
  const vh = win.innerHeight || 800;

  // Position focused popover near the selected element without leaving the viewport
  const popoverStyle = useMemo(() => {
    if (!selectedPin) return undefined;
    const width = Math.min(400, vw - 24);
    const left = clamp(selectedPin.rect.left, 12, vw - width - 12);
    const spaceBelow = vh - selectedPin.rect.bottom - 16;
    if (spaceBelow >= 220 || spaceBelow >= selectedPin.rect.top) {
      return { left: `${left}px`, top: `${clamp(selectedPin.rect.bottom + 8, 12, vh - 120)}px`, width: `${width}px` };
    }
    return { left: `${left}px`, bottom: `${clamp(vh - selectedPin.rect.top + 8, 12, vh - 120)}px`, width: `${width}px` };
  }, [selectedPin, vw, vh]);

  return (
    <div class="luci-theme" data-theme={readUiPrefs(doc).theme}>
      {/* Subtle element highlight ring whenever hovering a pin/row, viewing a pin popover, or locating Changes items */}
      {activeHighlightRects.map((rect, idx) => (
        <div
          key={`hl:${idx}`}
          class="highlight os-highlight"
          data-part="on-spec-highlight"
          aria-hidden="true"
          style={{
            left: `${rect.left - 3}px`,
            top: `${rect.top - 3}px`,
            width: `${rect.width + 6}px`,
            height: `${rect.height + 6}px`
          }}
        />
      ))}

      {/* Annotate-style on-page component pins (only while their element is inside the viewport) */}
      {pinsVisible && livePins.map(({ comp, rect, snippet }) => {
        if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return null;
        const pinLeft = clamp(rect.right - 14, 8, vw - 52);
        const pinTop = clamp(rect.top - 14, 8, vh - 36);
        const isSelected = selectedPinId === comp.id;
        const diffCount = comp.state === 'drift' ? comp.differences.length : 0;
        const label = `${comp.name}${snippet && snippet.toLowerCase() !== comp.name.toLowerCase() ? ` | "${snippet}"` : ''}: ${badgeLabel(comp)}`;

        return (
          <button
            key={comp.id}
            type="button"
            class="os-pin"
            data-part="on-spec-pin"
            data-spec-state={comp.state}
            data-component-id={comp.id}
            data-selected={isSelected ? 'true' : undefined}
            aria-label={label}
            aria-expanded={isSelected}
            title={label}
            style={{ left: `${pinLeft}px`, top: `${pinTop}px` }}
            onPointerEnter={() => setHoveredId(comp.id)}
            onPointerLeave={() => setHoveredId(prev => (prev === comp.id ? null : prev))}
            onClick={(e: Event) => {
              e.stopPropagation();
              setOpen(false);
              setSelectedPinId(prev => (prev === comp.id ? null : comp.id));
            }}
          >
            <span class={earnedIds.has(comp.id) ? 'os-paw-earned' : undefined}>
              <Icon icon={IconOnSpec} size="compact" />
            </span>
            {diffCount > 0 && <span class="os-pin-count">{diffCount}</span>}
          </button>
        );
      })}

      {/* Focused single-component popover anchored right beside the clicked pin */}
      {selectedPin && popoverStyle && (
        <div
          class="os-popover"
          role="dialog"
          aria-label={`On spec: ${componentTitle(selectedPin.comp.name, selectedPin.snippet)}`}
          data-part="on-spec-popover"
          data-component-id={selectedPin.comp.id}
          style={popoverStyle}
        >
          {errorMsg && <p class="os-sub" role="alert">{errorMsg}</p>}
          {renderRolePrompt()}
          {renderComponentBody(selectedPin.comp, selectedPin.snippet, 'popover')}
        </div>
      )}

      {hoverInfo && (
        <div
          class="os-hover-badge"
          data-part="on-spec-hover-badge"
          data-spec-state={hoverInfo.state}
          style={{ left: `${hoverInfo.x}px`, top: `${hoverInfo.y}px` }}
        >
          <StateIcon state={hoverInfo.state} />
          <span>{badgeLabel(hoverInfo)}</span>
        </div>
      )}

      <span class="os-sr-only" aria-live="polite" data-part="pill-live">{checkingPill ? 'Checking…' : showPill ? pillLabel : ''}</span>

      {pillVisible && (
        <div class="os-result-place">
          <div class="os-result" data-part="result-pill" data-has-side-effects={sideEffectCount > 0 ? 'true' : undefined} ref={pillRef}>
            {checkingPill ? <span data-part="result-text">Checking…</span> : (
              <>
                <span class={pillEarned ? 'os-paw-earned' : undefined}>
                  <Icon icon={urgentPill.icon === 'warning' ? IconWarning : IconOnSpec} size="compact" />
                </span>
                <span data-part="result-text">{pillLabel}</span>
                <button type="button" class="btn-primary btn-sm" data-action="open-result" onClick={togglePanel}>Open</button>
                <button type="button" class="btn-ghost btn-sm btn-icon" data-action="dismiss-result" aria-label="Dismiss" data-tip="Dismiss" onClick={e => { markResultSeen(); if (e.detail === 0) callbacks.onPillClosedByKey?.(); }}>
                  <Icon icon={IconClose} size="compact" />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {open && (
        <div class="os-panel" role="dialog" aria-label="Blink" data-part="on-spec-panel" ref={panelRef} data-side={panelSide} data-past-pill={pastPill ? 'true' : undefined} data-pointing={anyPointing ? 'true' : undefined}>
          {!anyPointing && (
            <div class="os-head">
            <h2 class="os-title">
              <span>Blink</span>
            </h2>
            <div class="os-head-actions">
              <button
                type="button"
                class={`btn-secondary btn-sm btn-icon${checkState === 'done' ? ' os-btn-done' : ''}`}
                data-action="check-now"
                data-check-state={checkState}
                aria-busy={checkState === 'checking' ? 'true' : undefined}
                aria-label={checkState === 'checking' ? 'Checking' : checkState === 'done' ? 'Checked' : 'Re-check'}
                data-tip={checkState === 'checking' ? 'Checking…' : checkState === 'done' ? 'Checked just now' : 'Re-run On spec checks right now'}
                data-tip-align="right"
                disabled={busy || checkState === 'checking' || checkState === 'cooldown'}
                onClick={() => void runCheckNow()}
              >
                {checkState === 'checking'
                  ? <ButtonSpinner />
                  : <Icon icon={checkState === 'done' ? IconSuccess : checkState === 'failed' ? IconWarning : IconReset} size="compact" />}
              </button>
              <button
                type="button"
                class="btn-secondary btn-sm btn-icon"
                data-action="toggle-pins"
                aria-pressed={pinsVisible}
                aria-label={pinsVisible ? 'Hide pins on page' : 'Show pins on page'}
                data-tip={pinsVisible ? 'Hide pins on page' : 'Show pins on page'}
                data-tip-align="right"
                onClick={() => {
                  dismissRemovedUndo();
                  setPinsVisible(v => {
                    const next = !v;
                    if (!next) setSelectedPinId(null);
                    return next;
                  });
                }}
              >
                <Icon icon={pinsVisible ? IconCheck : IconHide} size="compact" />
              </button>
              <button
                type="button"
                class="btn-secondary btn-sm btn-icon"
                data-action="copy-spec-report"
                aria-label={copied ? 'Copied' : 'Copy report'}
                data-tip={copied ? 'Copied' : 'Copy report'}
                data-tip-align="right"
                onClick={() => void copyReport()}
              >
                <Icon icon={copied ? IconSuccess : IconCopy} size="compact" />
              </button>
              {panelTab === 'changes' && blinkEnabled && callbacks.onKeepChanges && !blink?.disconnected && blink?.supported !== false && Boolean(blinkResult && blinkResult.status !== 'no-change') && (
                <button
                  type="button"
                  class="btn-secondary btn-sm"
                  data-action="keep-changes"
                  disabled={keepBusy || Boolean(blink?.disconnected)}
                  onClick={() => void handleKeepChanges()}
                >
                  Keep changes
                </button>
              )}
              <button
                type="button"
                class="btn-ghost btn-sm btn-icon"
                data-action="close-on-spec"
                aria-label="Close On spec"
                data-tip="Close On spec panel"
                data-tip-align="right"
                onClick={() => setOpen(false)}
              >
                <Icon icon={IconClose} size="compact" />
              </button>
            </div>
          </div>
          )}

          {!anyPointing && (blinkEnabled || hasFigmaContent) && (
            <div class="os-tabs" role="tablist" aria-label="On spec views">
              <button
                type="button"
                role="tab"
                data-tab="on-spec"
                aria-selected={panelTab === 'on-spec'}
                onClick={() => {
                  dismissRemovedUndo();
                  setPanelTab('on-spec');
                }}
              >
                <span>On spec</span>
              </button>
              {blinkEnabled && (
                <button
                  type="button"
                  role="tab"
                  data-tab="changes"
                  aria-selected={panelTab === 'changes'}
                  onClick={() => {
                    dismissRemovedUndo();
                    setPanelTab('changes');
                  }}
                >
                  <span>{BLINK_TEXT.tabLabel}</span>
                </button>
              )}
              {hasFigmaContent && (
                <button
                  type="button"
                  role="tab"
                  data-tab="figma"
                  aria-selected={panelTab === 'figma'}
                  onClick={() => {
                    dismissRemovedUndo();
                    setPanelTab('figma');
                  }}
                >
                  <span>Figma{figmaReviewCount > 0 ? ` (${figmaReviewCount})` : ''}</span>
                </button>
              )}
            </div>
          )}

          {pointingMatch ? (
            <PointingBanner
              onCancel={() => {
                setPointingMatch(null);
                callbacks.onCancelFigmaPicker?.();
              }}
            />
          ) : panelTab === 'changes' && blinkEnabled ? (
            <div class="os-changes-panel" data-part="changes-panel">
              {errorMsg && <p class="os-sub" role="alert">{errorMsg}</p>}
              {blink?.disconnected ? (
                <p class="os-summary" data-part="changes-disconnected">Luci isn't running</p>
              ) : blink && !blink.supported ? (
                <p class="os-summary" data-part="changes-summary">
                  {blinkResult?.summaryLine ?? BLINK_TEXT.unsupportedDevServer}
                </p>
              ) : !blinkResult ? (
                blink && !blink.editTrackingActive ? (
                  <>
                    <p class="os-summary" data-part="changes-summary">{BLINK_TEXT.hooksMissingLead}</p>
                    <p class="os-sub" data-part="changes-hint">{BLINK_TEXT.hooksMissingHint}</p>
                  </>
                ) : (
                  <p class="os-summary" data-part="changes-summary">{BLINK_TEXT.noVisibleChange}</p>
                )
              ) : (
                <>
                  {blinkResult.summaryLine !== null && (
                    <p class="os-summary" data-part="changes-summary">{isBlinkPreview ? BLINK_TEXT.previewHeadline(blinkResult.summaryLine) : blinkResult.summaryLine}</p>
                  )}
                  {isBlinkPreview && (
                    <p class="os-sub" data-part="changes-preview">{BLINK_TEXT.previewDetail}</p>
                  )}
                  {blinkResult.statusDetail && (
                    <p class="os-sub" data-part="changes-hint">{blinkResult.statusDetail}</p>
                  )}
                  {blinkResult.coverageLine && (
                    <p class="os-sub" data-part="changes-coverage">{blinkResult.coverageLine}</p>
                  )}

                  {(() => {
                    const specBySelector = new Map<string, SpecComponent>();
                    for (const c of components) {
                      if (c.selector) specBySelector.set(c.selector, c);
                    }
                    const itemMetaMap = blinkResult.itemMetaByKey ?? {};
                    const peekMap = blink?.peekStylesByKey ?? {};

                    const buildSectionGroups = (
                      sectionId: string,
                      bucket: 'side-effect' | 'asked-for' | 'not-checked',
                      allowPeek: boolean,
                      rawItems: ReadonlyArray<{
                        name: string;
                        component?: string;
                        selector: string;
                        structuralKey: string;
                        reason?: string;
                        descendantCount?: number;
                        descendantMessage?: string;
                        editedFile?: string | null;
                        changes?: PushBackChange[];
                        fileUnsure?: boolean;
                        inside?: PushBackInside[];
                        insideUnsure?: boolean;
                      }>
                    ): ChangesGroup[] => {
                      const groups: ChangesGroup[] = [];
                      const byKey = new Map<string, ChangesGroup>();
                      for (const item of rawItems) {
                        const meta = itemMetaMap[item.structuralKey];
                        const componentName = meta?.component || item.component || item.name;
                        const liveEl = findLiveElement(doc, item.selector);
                        const variant = specBySelector.get(item.selector)?.variant?.trim()
                          || liveEl?.getAttribute('data-variant')?.trim()
                          || '';
                        const changeLine = meta?.changeSummary || formatFallbackPeekChangeLine(peekMap[item.structuralKey]);
                        const reasonLine = bucket === 'side-effect' && item.reason ? item.reason : '';
                        const changeKey = `${changeLine}\0${reasonLine}`;
                        const groupKey = `${componentName}\0${variant}\0${changeKey}`;
                        let grp = byKey.get(groupKey);
                        if (!grp) {
                          grp = {
                            id: `${sectionId}:${groups.length}:${componentName}`,
                            bucket,
                            component: componentName,
                            variant,
                            changeLine,
                            reasonLine,
                            changeKey,
                            allowPeek,
                            ...(item.editedFile ? { editedFile: item.editedFile } : {}),
                            items: [],
                            differentFromOtherCount: 0
                          };
                          byKey.set(groupKey, grp);
                          groups.push(grp);
                        }
                        grp.items.push({
                          name: item.name,
                          selector: item.selector,
                          structuralKey: item.structuralKey,
                          text: readChangesElementText(liveEl, item.name),
                          section: readChangesSectionName(doc, liveEl),
                          descendantCount: item.descendantCount ?? 0,
                          changes: item.changes ?? [],
                          ...(item.fileUnsure ? { fileUnsure: true } : {}),
                          ...(item.inside ? { inside: item.inside } : {}),
                          ...(item.insideUnsure ? { insideUnsure: true } : {}),
                          ...(item.component ? { component: item.component } : {}),
                          ...(item.descendantMessage ? { descendantMessage: item.descendantMessage } : {})
                        });
                      }
                      return groups;
                    };

                    const untracedByFile = new Map<string, typeof blinkResult.unattributedNotChecked>();
                    const plainUnattributed: typeof blinkResult.unattributedNotChecked = [];
                    for (const item of blinkResult.unattributedNotChecked) {
                      if (item.untracedFile) {
                        const list = untracedByFile.get(item.untracedFile) ?? [];
                        list.push(item);
                        untracedByFile.set(item.untracedFile, list);
                      } else {
                        plainUnattributed.push(item);
                      }
                    }

                    const sideEffectGroups = buildSectionGroups('se', 'side-effect', true, blinkResult.sideEffects);
                    const askedForGroups = buildSectionGroups('af', 'asked-for', true, blinkResult.askedFor);
                    const externalSectionGroups = blinkResult.externalNotChecked.map((grp, gIdx) => ({
                      grp,
                      gIdx,
                      groups: buildSectionGroups(`ext:${gIdx}`, 'not-checked', true, grp.items)
                    }));
                    const untracedSectionGroups = [...untracedByFile.entries()].map(([file, items], gIdx) => ({
                      file,
                      items,
                      gIdx,
                      groups: buildSectionGroups(`untr:${gIdx}`, 'not-checked', false, items)
                    }));
                    const plainUnattributedGroups = buildSectionGroups('un', 'not-checked', false, plainUnattributed);

                    // "Changed differently from the other N <Component>s.": per bucket, counting only component roots
                    // (not inner elements) in the other groups of the same component (R-6)
                    const allGroups: ChangesGroup[] = [
                      ...sideEffectGroups,
                      ...askedForGroups,
                      ...externalSectionGroups.flatMap(s => s.groups),
                      ...untracedSectionGroups.flatMap(s => s.groups),
                      ...plainUnattributedGroups
                    ];
                    const groupsByComponent = new Map<string, ChangesGroup[]>();
                    for (const g of allGroups) {
                      const compKey = `${g.bucket}\0${g.component}`;
                      const list = groupsByComponent.get(compKey) ?? [];
                      list.push(g);
                      groupsByComponent.set(compKey, list);
                    }
                    const rootCount = (g: ChangesGroup): number =>
                      g.items.filter(i => itemMetaMap[i.structuralKey]?.componentRoot).length;
                    for (const compGroups of groupsByComponent.values()) {
                      const distinctChanges = new Set(compGroups.map(g => g.changeKey));
                      if (distinctChanges.size <= 1) continue;
                      let primary = compGroups[0]!;
                      for (const g of compGroups) {
                        if (g.items.length > primary.items.length) primary = g;
                      }
                      for (const g of compGroups) {
                        if (g === primary || g.changeKey === primary.changeKey) continue;
                        let otherCount = 0;
                        for (const o of compGroups) {
                          if (o.changeKey !== g.changeKey) otherCount += rootCount(o);
                        }
                        g.differentFromOtherCount = otherCount;
                      }
                    }

                    const renderChangesGroup = (group: ChangesGroup) => {
                      const isPeeking = activePeekRowId === group.id;
                      const isExpanded = Boolean(expandedGroups[group.id]);
                      const hiddenCount = Math.max(0, group.items.length - 3);
                      const visibleItems = isExpanded ? group.items : group.items.slice(0, 3);
                      const bucketIcon = group.bucket === 'side-effect'
                        ? IconWarning
                        : group.bucket === 'asked-for'
                          ? IconSuccess
                          : IconInfo;
                      const singleItem = group.items.length === 1 ? group.items[0]! : null;
                      const showLabel = singleItem ? 'Show on page' : 'Show all on page';
                      const showAriaLabel = singleItem
                        ? `Show ${singleItem.name} on page`
                        : `Show all ${group.component} on page`;
                      const peekAriaLabel = singleItem
                        ? `Peek before and after for ${singleItem.name}`
                        : `Peek before and after for ${group.component}`;
                      // Elements in one row look changed alike, but each can have its own text or attribute
                      const { shared, own } = splitPushBackChanges(group.items.map(i => i.changes));
                      const pushBackName = singleItem ? singleItem.name : group.component;
                      // A preview can still change before the agent's turn ends
                      const changeId = group.bucket === 'side-effect' && callbacks.onPushBack && !isBlinkPreview
                        ? pushBackChangeId(routeOf(win.location.href), group.items.map((i, n) => ({ key: i.structuralKey, changes: own[n]!, inside: i.inside })), shared)
                        : null;
                      const tried = changeId ? pushBacks[changeId] : undefined;
                      const pushState = changeId && blink?.pushedBack?.includes(changeId) ? 'sent' : tried?.state === 'sent' ? undefined : tried?.state;
                      const pushBack = () => void handlePushBack({
                        changeId: changeId!,
                        name: pushBackName,
                        reason: group.reasonLine,
                        ...(group.editedFile && !group.items.some(i => i.fileUnsure) ? { file: group.editedFile } : {}),
                        changes: shared,
                        items: group.items.map((i, n) => ({ key: i.structuralKey, selector: i.selector, changes: own[n]!, ...(i.inside ? { inside: i.inside } : {}), ...(i.insideUnsure ? { insideUnsure: true } : {}), ...(i.component ? { component: i.component } : {}), changedInside: i.descendantCount > 0 })),
                        keep: askedForGroups.map(g => (g.changeLine ? `${g.component}: ${g.changeLine}` : g.component)).slice(0, 20)
                      });

                      return (
                        <li
                          key={group.id}
                          class="os-row os-changes-group"
                          data-part="changes-row"
                          data-bucket={group.bucket}
                          data-group-component={group.component}
                          data-group-count={group.items.length}
                        >
                          <div class="os-group-header" data-part="changes-group-header">
                            <div class="os-row-top">
                              <span class="os-changes-row-title">
                                <span class="os-changes-row-icon"><Icon icon={bucketIcon} size="compact" /></span>
                                <span class="os-comp-name" data-part="changes-group-name">{group.component}</span>
                                {group.variant && (
                                  <Badge class="os-group-variant" data-part="changes-group-variant"><span>{group.variant}</span></Badge>
                                )}
                                <Count n={group.items.length} class="os-group-count" data-part="changes-group-count" />
                              </span>
                            </div>
                            {group.changeLine && (
                              <p class="os-sub os-group-change" data-part="changes-group-change">{group.changeLine}</p>
                            )}
                            {group.reasonLine && (
                              <p class="os-sub">{group.reasonLine}</p>
                            )}
                            {group.differentFromOtherCount > 0 && (
                              <p class="os-sub" data-part="changes-group-diff-note">
                                {BLINK_TEXT.changedDifferentlyFromOthers(group.differentFromOtherCount, group.component)}
                              </p>
                            )}
                          </div>

                          <hr class="os-group-divider" />

                          <ul class="os-group-items" data-part="changes-group-items">
                            {visibleItems.map((entry, idx) => (
                              <li key={`${group.id}:item:${entry.structuralKey}:${idx}`} class="os-group-item" data-part="changes-group-item">
                                <div class="os-group-item-main">
                                  <div class="os-group-item-label">
                                    <span>"{entry.text}"</span>
                                    {entry.section && (
                                      <span class="os-group-item-section"> · {entry.section}</span>
                                    )}
                                  </div>
                                  {entry.descendantCount > 0 && (
                                    <p class="os-sub" data-part="changes-descendants">
                                      {entry.descendantMessage ?? BLINK_TEXT.descendantsChanged(entry.descendantCount)}
                                    </p>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  class="btn-ghost btn-sm btn-icon os-locate-btn"
                                  data-part="blink-locate"
                                  data-tip="Show on page"
                                  data-tip-pos="above"
                                  data-tip-align="right"
                                  aria-label={`Show ${entry.text} on page`}
                                  onClick={() => showElementOnPage(entry.selector)}
                                >
                                  <Icon icon={IconLocate} size="compact" />
                                </button>
                              </li>
                            ))}
                          </ul>

                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              class="btn-link btn-sm os-group-toggle"
                              data-action="blink-group-toggle"
                              aria-expanded={isExpanded}
                              onClick={() => setExpandedGroups(prev => ({ ...prev, [group.id]: !isExpanded }))}
                            >
                              {isExpanded ? BLINK_TEXT.seeLess : BLINK_TEXT.seeMore(hiddenCount)}
                            </button>
                          )}

                          <hr class="os-group-divider" />

                          <div class="os-group-actions">
                            <button
                              type="button"
                              class="btn-secondary btn-sm"
                              data-action="blink-show-on-page"
                              aria-label={showAriaLabel}
                              onClick={() => showElementsOnPage(group.items.map(i => i.selector))}
                            >
                              {showLabel}
                            </button>
                            {group.allowPeek && (
                              <button
                                type="button"
                                class="btn-secondary btn-sm"
                                data-action="blink-peek"
                                aria-pressed={isPeeking}
                                aria-label={peekAriaLabel}
                                onClick={() => toggleGroupPeek(group.id, group.items)}
                              >
                                {isPeeking ? 'Showing before · After' : 'Blink before/after'}
                              </button>
                            )}
                            {changeId && (
                              <button
                                type="button"
                                class="btn-secondary btn-sm"
                                data-action="blink-push-back"
                                {...(pushState === 'sending' || pushState === 'sent' ? {} : { 'aria-label': `Push back side effect on ${pushBackName}` })}
                                disabled={pushState === 'sending' || pushState === 'sent'}
                                onClick={pushBack}
                              >
                                {pushState === 'sending' ? BLINK_TEXT.pushBackSending : pushState === 'sent' ? BLINK_TEXT.pushBackSent : BLINK_TEXT.pushBack}
                              </button>
                            )}
                          </div>
                          {changeId && (
                            <p class={pushState === 'copied' || pushState === 'failed' ? 'os-sub' : 'os-sr-only'} role="status" data-part="push-back-status">
                              {pushState === 'sending' ? BLINK_TEXT.pushBackSending
                                : pushState === 'sent' ? BLINK_TEXT.pushBackSent
                                  : pushState === 'copied' ? BLINK_TEXT.pushBackCopied
                                    : pushState === 'failed' ? BLINK_TEXT.pushBackFailed : ''}
                            </p>
                          )}
                          {tried?.state === 'failed' && pushState === 'failed' && (
                            <textarea class="os-push-back-text" data-part="push-back-text" readOnly rows={6} aria-label={BLINK_TEXT.pushBack} value={tried.text}
                              onFocus={e => (e.currentTarget as HTMLTextAreaElement).select()} />
                          )}
                        </li>
                      );
                    };

                    return (
                      <>
                        {sideEffectGroups.length > 0 && (
                          <section class="os-changes-section" data-part="changes-section-side-effects">
                            <h3 class="os-changes-heading">{BLINK_TEXT.headingSideEffects(blinkResult.sideEffects.length)}</h3>
                            <ul class="os-list" data-part="changes-side-effects-list">
                              {sideEffectGroups.map(renderChangesGroup)}
                            </ul>
                          </section>
                        )}

                        {askedForGroups.length > 0 && (
                          <section class="os-changes-section" data-part="changes-section-asked-for">
                            <h3 class="os-changes-heading">{BLINK_TEXT.headingAskedFor(blinkResult.askedFor.length)}</h3>
                            <ul class="os-list" data-part="changes-asked-for-list">
                              {askedForGroups.map(renderChangesGroup)}
                            </ul>
                          </section>
                        )}

                        {blinkResult.movedAlong.length > 0 && (
                          <section class="os-changes-section" data-part="changes-section-moved-along">
                            <h3 class="os-changes-heading">{BLINK_TEXT.headingMovedAlong(blinkResult.movedAlong.length)}</h3>
                            <ul class="os-list" data-part="changes-moved-along-list">
                              {blinkResult.movedAlong.map((item, idx) => {
                                const rowId = `ma:${item.structuralKey}:${idx}`;
                                const isPeeking = activePeekRowId === rowId;
                                return (
                                  <li key={rowId} class="os-row" data-part="changes-row" data-bucket="moved-along">
                                    <div class="os-row-top">
                                      <span class="os-changes-row-title">
                                        <span class="os-changes-row-icon"><Icon icon={IconInfo} size="compact" /></span>
                                        <span class="os-comp-name">{item.name}</span>
                                      </span>
                                    </div>
                                    <p class="os-sub">{item.reason}</p>
                                    <div class="os-group-actions">
                                      <button
                                        type="button"
                                        class="btn-secondary btn-sm"
                                        data-action="blink-show-on-page"
                                        aria-label={`Show ${item.name} on page`}
                                        onClick={() => showElementOnPage(item.selector)}
                                      >
                                        Show on page
                                      </button>
                                      <button
                                        type="button"
                                        class="btn-secondary btn-sm"
                                        data-action="blink-peek"
                                        aria-pressed={isPeeking}
                                        aria-label={`Peek before and after for ${item.name}`}
                                        onClick={() => toggleRowPeek(rowId, item.selector, item.structuralKey)}
                                      >
                                        {isPeeking ? 'Showing before · After' : 'Blink before/after'}
                                      </button>
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          </section>
                        )}

                        {externalSectionGroups.map(({ grp, gIdx, groups }) => (
                          <section key={`ext:${grp.file}:${gIdx}`} class="os-changes-section" data-part="changes-section-external-not-checked">
                            <h3 class="os-changes-heading">{grp.message}</h3>
                            <ul class="os-list" data-part="changes-not-checked-list">
                              {groups.map(renderChangesGroup)}
                            </ul>
                          </section>
                        ))}

                        {(blinkResult.sharedPageChanges?.length ?? 0) > 0 && (
                          <section class="os-changes-section" data-part="changes-section-shared-changes">
                            <h3 class="os-changes-heading">{BLINK_TEXT.headingSharedChanges(blinkResult.sharedPageChanges!.length)}</h3>
                            <ul class="os-list" data-part="changes-shared-changes-list">
                              {blinkResult.sharedPageChanges!.map((item, idx) => {
                                const rowId = `sh:${item.structuralKey}:${idx}`;
                                const isPeeking = activePeekRowId === rowId;
                                return (
                                  <li key={rowId} class="os-row" data-part="changes-row" data-bucket="not-checked">
                                    <div class="os-row-top">
                                      <span class="os-changes-row-title">
                                        <span class="os-changes-row-icon"><Icon icon={IconInfo} size="compact" /></span>
                                        <span class="os-comp-name">{item.name}</span>
                                      </span>
                                      {item.sourceFile && <span class="os-comp-sel">{item.sourceFile}</span>}
                                    </div>
                                    <div class="os-group-actions">
                                      <button
                                        type="button"
                                        class="btn-secondary btn-sm"
                                        data-action="blink-show-on-page"
                                        aria-label={`Show ${item.name} on page`}
                                        onClick={() => showElementOnPage(item.selector)}
                                      >
                                        Show on page
                                      </button>
                                      <button
                                        type="button"
                                        class="btn-secondary btn-sm"
                                        data-action="blink-peek"
                                        aria-pressed={isPeeking}
                                        aria-label={`Peek before and after for ${item.name}`}
                                        onClick={() => toggleRowPeek(rowId, item.selector, item.structuralKey)}
                                      >
                                        {isPeeking ? 'Showing before · After' : 'Blink before/after'}
                                      </button>
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          </section>
                        )}

                        {untracedSectionGroups.map(({ file, items, gIdx, groups }) => (
                          <section key={`untr:${file}:${gIdx}`} class="os-changes-section" data-part="changes-section-untraced-not-checked">
                            <h3 class="os-changes-heading">{BLINK_TEXT.untracedStyleChangeGroup(items.length, file)}</h3>
                            <ul class="os-list" data-part="changes-untraced-list">
                              {groups.map(renderChangesGroup)}
                            </ul>
                          </section>
                        ))}

                        {plainUnattributedGroups.length > 0 && (
                          <section class="os-changes-section" data-part="changes-section-unattributed-not-checked">
                            <h3 class="os-changes-heading">
                              {blinkResult.unattributedMessage ?? BLINK_TEXT.unattributedNotChecked(plainUnattributed.length)}
                            </h3>
                            <ul class="os-list" data-part="changes-unattributed-list">
                              {plainUnattributedGroups.map(renderChangesGroup)}
                            </ul>
                          </section>
                        )}
                      </>
                    );
                  })()}
                </>
              )}
            </div>
          ) : panelTab === 'figma' && figma ? (
            <FigmaPanel
              doc={doc}
              data={figma}
              role={profile.role}
              onPointingChange={setFigmaPointing}
              callbacks={{
                ...(callbacks.onAnswerFigmaQuestion
                  ? { onAnswerQuestion: async input => { dismissRemovedUndo(); await callbacks.onAnswerFigmaQuestion?.(input); } }
                  : {}),
                ...(callbacks.onDecideFigmaDiff
                  ? { onDecideDiff: async input => { dismissRemovedUndo(); await callbacks.onDecideFigmaDiff?.(input); } }
                  : {}),
                ...(callbacks.onChangeFigmaMatch
                  ? { onChangeLayerMatch: async input => { dismissRemovedUndo(); await callbacks.onChangeFigmaMatch?.(input); } }
                  : {}),
                ...(callbacks.onStartFigmaPicker
                  ? { onStartPicker: req => { dismissRemovedUndo(); callbacks.onStartFigmaPicker?.(req); } }
                  : {}),
                ...(callbacks.onCancelFigmaPicker ? { onCancelPicker: callbacks.onCancelFigmaPicker } : {})
              }}
            />
          ) : (
            <>
              <p class="os-summary" data-part="on-spec-summary">
                {checkState === 'checking'
                  ? 'Checking components…'
                  : checkState === 'done'
                    ? `${summaryText} · Checked just now · Role: ${profile.role}`
                    : components.length === 0
                      ? `No components checked yet. Save a component rule in Capture or edit a ruled component. · Role: ${profile.role}`
                      : `${summaryText} · ${components.every(c => c.state === 'on-spec') ? SPEC_MATCHES_PHRASE : `Widths: ${state.widths.map(w => `${w}px`).join(', ')}`} · Role: ${profile.role}`}
              </p>

              {errorMsg && <p class="os-sub" role="alert">{errorMsg}</p>}
              {renderRolePrompt()}

              {components.length > 0 && (
                <ul class="os-list" data-part="on-spec-list">
                  {components.map(comp => {
                    const pin = pinById.get(comp.id);
                    return (
                      <li
                        key={comp.id}
                        class="os-row"
                        data-part="on-spec-row"
                        data-spec-state={comp.state}
                        data-component-id={comp.id}
                        onPointerEnter={() => { if (pin) setHoveredId(comp.id); }}
                        onPointerLeave={() => setHoveredId(prev => (prev === comp.id ? null : prev))}
                      >
                        {renderComponentBody(comp, pin?.snippet ?? '', 'list')}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Mount the calm On spec pill, on-page pins, overview panel, and optional hover badge in its own shadow root. */
export function mountOnSpec(options: OnSpecMountOptions): OnSpecHandle {
  const doc = options.doc ?? document;
  loadFonts(doc);

  // One On spec host per document
  doc.querySelectorAll(ON_SPEC_TAG).forEach(el => el.remove());

  const host = doc.createElement(ON_SPEC_TAG);
  host.setAttribute(LUCI_UI_ATTRIBUTE, '');
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  // The devtool's compact settings, as its other panels load them (S-5)
  style.textContent = `${UI_CSS}\n${COMPACT_CSS}\n${ON_SPEC_CSS}`;
  const mountEl = doc.createElement('div');
  root.append(style, mountEl);
  doc.documentElement.appendChild(host);

  let snap: ExternalSnapshot = {
    data: { ...options.initial },
    open: false,
    revealReq: null
  };
  let revealSeq = 0;
  const listeners = new Set<() => void>();
  const emit = () => { for (const fn of listeners) fn(); };

  const store: OnSpecStore = {
    get: () => snap,
    setOpen(v: boolean) {
      if (snap.open === v) return;
      snap = { ...snap, open: v };
      emit();
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    toggle() {}
  };

  // Mount Preact root ONCE; all subsequent updates flow through React/Preact state via `store`
  render(<OnSpecView doc={doc} store={store} callbacks={options.callbacks} seenStore={options.seenStore} />, mountEl);

  return {
    host,
    update(next) {
      snap = { ...snap, data: { ...snap.data, ...next } };
      emit();
    },
    revealPins(opts = {}) {
      revealSeq += 1;
      snap = { ...snap, revealReq: { seq: revealSeq, ...opts } };
      emit();
    },
    open() {
      store.setOpen(true);
    },
    close() {
      store.setOpen(false);
    },
    toggle() {
      store.toggle();
    },
    destroy() {
      listeners.clear();
      render(null, mountEl);
      host.remove();
    }
  };
}
