/**
 * The dev toolbar (M6): Luci in your own app while you develop it. Two modes in one bar: Feedback
 * (annotate the app for your agent) and Capture (the extension's tools, with "Save to project").
 * With `luci serve` running in the project, feedback and saved captures go to .luci/, where the
 * agent reads them through luci-mcp; without it, feedback stays in this browser and the bar says
 * how to connect.
 */
import {
  LUCI_UI_ATTRIBUTE, TOOLBAR_REPLACE_EVENT, UI_PREFS_EVENT,
  captureElementRuleMarkdown, detectPageReactViteMarkers, mountOnSpec, mountToolbar, mountUpdateBanner, readBlinkSettings, readUiPrefs, startBlinkWatcher, startSpecWatcher, writeUiPrefs,
  type BarPlace, type BasketStore, type BlinkButtonState, type BlinkChangesViewData, type BlinkClientSettings, type BlinkWatcherHandle, type BlinkWatcherState, type CheckNote, type FigmaPanelData, type FigmaPickRequest, type OnSpecHandle, type PushBackOutcome, type PushBackRequest, type OnSpecSettingsBridge,
  type SpecRuleFile, type SpecWatcherHandle, type ToolbarHandle, type UpdateBannerHandle, type UpdatesBridge
} from '@luci-dev/capture';
import {
  DEFAULT_SPEC_WIDTHS,
  basketItemSchema,
  captureFileName,
  readComponentFile,
  type BasketItem,
  type CaptureSettings,
  type CheckRun,
  type OnSpecConfig,
  type SpecComponent,
  type SpecTaskState
} from '@luci-dev/format/capture';
import { OPEN_STATUSES, formatPushBackPrompt, isPushBackUndone, pushBackNote, routeOf, type FeedbackItem, type PushBackElementNow, type ReviewerRole } from '@luci-dev/format/feedback';
import { ANIMATIONS_CSS, COPY, TOKENS_CSS, mascotSvg } from '@luci-dev/ui';
import {
  DEFAULT_FEEDBACK_SETTINGS,
  bridgeBackend,
  bridgeReachable,
  browserBackend,
  describeTarget,
  frameworkDetails,
  mountFeedback,
  mountLayout,
  querySelectorDeep,
  copyToClipboard,
  resolverFor,
  type BridgeHealth,
  type PushBackInput,
  type FeedbackBackend,
  type FeedbackSettings,
  type KeyValue
} from '@luci-dev/feedback';

export const DEFAULT_BRIDGE = 'http://127.0.0.1:4545';
export const LAUNCHER_TAG = 'luci-launcher';
export type Mode = 'feedback' | 'layout' | 'capture';
/** The modes, as the switch shows them. */
export const MODES = [
  { id: 'feedback', label: 'Feedback', title: 'Feedback: click elements or highlight text to pin notes with source lines for your agent' },
  { id: 'layout', label: 'Layout', title: 'Layout: resize, move, insert parts or sketch a new page, then send the plan to your agent' },
  { id: 'capture', label: 'Capture', title: 'Capture: measure components, text, colours, spacing or check builds against saved rules' }
] as const;

export interface DevToolbarOptions {
  /** The `luci serve` address. Default: the one the script was served from, else http://127.0.0.1:4545. */
  bridge?: string;
  doc?: Document;
  /** Where settings, the basket and (without the bridge) feedback are kept. Default: localStorage. */
  storage?: KeyValue;
  /** The mode to open in (default: the last one used in this tab, else Feedback). */
  mode?: Mode;
}

export interface DevToolbarHandle {
  readonly backend: FeedbackBackend;
  /** Check for `luci serve` again; null when connected, else why not. */
  connect(): Promise<string | null>;
  mode(): Mode;
  show(mode: Mode): void;
  destroy(): void;
}

const KEYS = { capture: 'luci.capture.settings', feedback: 'luci.feedback.settings', basket: 'luci.basket', items: 'luci.feedback', mode: 'luci.mode', myTokens: 'luci.myTokens' } as const;

/** localStorage, or memory when the page cannot use it (a sandboxed frame, privacy settings). */
function defaultStorage(win: Window): KeyValue {
  try {
    const s = win.localStorage;
    s.getItem(KEYS.mode);
    return s;
  } catch {
    const m = new Map<string, string>();
    return { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } };
  }
}

const readJson = <T>(storage: KeyValue, key: string, fallback: T): T => {
  try { return { ...fallback, ...(JSON.parse(storage.getItem(key) ?? 'null') ?? {}) }; } catch { return fallback; }
};

/** The basket in the app's storage, so it survives reloads and pages of the app. */
export function storageBasket(storage: KeyValue, key: string = KEYS.basket): BasketStore {
  return {
    load: async () => {
      try {
        const raw = JSON.parse(storage.getItem(key) ?? '[]') as unknown[];
        return raw.flatMap(r => { const p = basketItemSchema.safeParse(r); return p.success ? [p.data as BasketItem] : []; });
      } catch {
        return [];
      }
    },
    save: async (items) => storage.setItem(key, JSON.stringify(items))
  };
}

/**
 * A design check's differences as feedback notes on the built component (intent fix): one note per
 * difference, each with what the design says and what was built, so the page-grouped prompt and
 * watch_feedback carry them like any note. Returns their IDs.
 */
export async function addCheckNotes(backend: FeedbackBackend, doc: Document, el: Element, notes: readonly CheckNote[]): Promise<string[]> {
  const { target, pageSource } = await describeTarget(el, backend.resolveFrames ? { serverResolve: backend.resolveFrames } : {});
  const page = { url: doc.location.href, title: doc.title, ...(pageSource ? { source: pageSource } : {}) };
  const refs: string[] = [];
  // One after another: each note's ID is the next on this page
  for (const n of notes) refs.push((await backend.add({ page, target, comment: n.comment, intent: 'fix', priority: n.priority, check: n.check })).ref);
  return refs;
}

export const CONNECTING_TAG = 'luci-connecting';

/** Keep at least this much of the window between a dragged bar and its edges. */
const EDGE = 8;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)));
/** CSS that puts something in a place's corner (the launcher, the connecting pill), never off screen. */
const cornerCss = (p: BarPlace, size: number) =>
  `${p.h}:min(${p.x}px, calc(100vw - ${size + EDGE}px));${p.v}:min(${p.y}px, calc(100vh - ${size + EDGE}px))`;

/** "Connecting to your project…" with a spinner, where the bar will appear. */
function connectingPill(doc: Document, place: BarPlace): HTMLElement {
  const host = doc.createElement(CONNECTING_TAG);
  host.setAttribute(LUCI_UI_ATTRIBUTE, '');
  const root = host.attachShadow({ mode: 'open' });
  // The Charcoal pill (the brand kit, On-page toolbar), with a ginger ring turning
  root.innerHTML = `<style>${TOKENS_CSS}
    div{position:fixed;${cornerCss(place, 40)};z-index:2147483647;display:flex;gap:8px;align-items:center;padding:8px 16px 8px 12px;border-radius:var(--luci-radius-full);
      background:var(--luci-color-bar);color:var(--luci-color-bar-ink);font:500 var(--luci-type-small-size)/var(--luci-type-small-line) var(--luci-font-body);box-shadow:var(--luci-shadow-edge),var(--luci-shadow-float)}
    i{width:14px;height:14px;border-radius:50%;border:2px solid var(--luci-color-bar-stroke);border-top-color:var(--luci-color-tool-active);animation:s .8s linear infinite}
    @keyframes s{to{transform:rotate(360deg)}}
    @media (prefers-reduced-motion: reduce){i{animation:none}}
  </style><div role="status" aria-live="polite" data-part="connecting"><i aria-hidden="true"></i><span>${COPY.devToolbar.connecting}</span></div>`;
  doc.documentElement.appendChild(host);
  return host;
}

/** Mount the dev toolbar once per page. */
export async function mountDevToolbar(options: DevToolbarOptions = {}): Promise<DevToolbarHandle> {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? window;
  const storage = options.storage ?? defaultStorage(win);
  const bridge = (options.bridge ?? (win as unknown as { __LUCI_BRIDGE__?: string }).__LUCI_BRIDGE__ ?? DEFAULT_BRIDGE).replace(/\/+$/, '');
  const figmaToken = (win as unknown as { __LUCI_FIGMA_TOKEN__?: string }).__LUCI_FIGMA_TOKEN__;

  const noteFor = (h: BridgeHealth) => (h.ok
    ? `luci serve is running, but ${h.project ?? 'its folder'} has no .luci/ yet: run \`luci init\` there. Until then, notes stay in this browser.`
    : h.unknownAddress && h.reason
      ? `${h.reason.replace(/\.$/, '')}, then click here.`
      : `Not connected to your project (${bridge}: ${h.reason ?? 'no answer'}). Run \`luci serve\` in it to save notes where your agent reads them, then click here. Until then, they stay in this browser.`);
  /*
   * Where the bar is: its dock's bottom corner by default (next to Luci's button), or where the person
   * dragged it (kept in the UI preferences as devPlace: the nearest corner and the distances from its
   * edges). Each mode's host gets data-h, data-v, --luci-x and --luci-y; the shared styles place the bar
   * and open its cards from there, on the side with room.
   */
  const homePlace = (): BarPlace => ({ h: readUiPrefs(doc).dock === 'left' ? 'left' : 'right', v: 'bottom', x: 12, y: 12 });
  let place: BarPlace = readUiPrefs(doc).devPlace ?? homePlace();

  // The bar's place says what Luci is doing while it looks for `luci serve` (up to a few seconds)
  const connecting = connectingPill(doc, place);
  let health: BridgeHealth;
  try {
    health = await bridgeReachable(bridge);
  } finally {
    connecting.remove();
  }
  let blinkWatcher: BlinkWatcherHandle | null = null;
  // Set further down, once there is a panel to show it in (kept notes move to the project before that)
  let syncPushBacks = async (): Promise<void> => undefined;
  /** Notes were added, changed or removed here: Blink asks again which ones are open. */
  const notesChanged = async (): Promise<void> => {
    await blinkWatcher?.syncAnnotations();
    await syncPushBacks();
  };
  const wrapBackendWithBlinkSync = (b: FeedbackBackend): FeedbackBackend => ({
    ...b,
    add: async (...args) => {
      const res = await b.add(...args);
      await notesChanged();
      return res;
    },
    change: async (...args) => {
      const res = await b.change(...args);
      await notesChanged();
      return res;
    },
    remove: async (...args) => {
      const res = await b.remove(...args);
      await notesChanged();
      return res;
    },
    clear: async (...args) => {
      const res = await b.clear(...args);
      await notesChanged();
      return res;
    }
  });
  let connected = health.ok && health.initialized;
  let backend: FeedbackBackend = connected
    ? wrapBackendWithBlinkSync(bridgeBackend(bridge, undefined, figmaToken))
    : browserBackend(storage, KEYS.items);
  let connectNote = noteFor(health);
  if (!connected) console.info(`Luci: ${connectNote}`);

  /**
   * Notes written while the page wasn't connected go to the project. One tab at a time, so two tabs that
   * reload together add each note once; a note leaves the browser only after the project has it.
   */
  const moveBrowserNotes = async (project: FeedbackBackend): Promise<void> => {
    const kept = browserBackend(storage, KEYS.items);
    if (!(await kept.list()).length) return;
    const move = async () => {
      const inProject = await project.list();
      const words = (i: FeedbackItem) => JSON.stringify([i.page.route, i.target.selector, i.target.selectedText, i.comment, i.intent, i.priority, i.layout, i.wireframe]);
      for (const item of await kept.list()) {
        // Moved before, but the answer got lost: that copy is newer than the note here. An older one is another note
        const at = inProject.findIndex(i => words(i) === words(item) && i.createdAt >= item.createdAt);
        const moved = at >= 0 ? inProject.splice(at, 1)[0]! : await project.add({
          page: item.page,
          target: item.target,
          comment: item.comment,
          intent: item.intent,
          priority: item.priority,
          ...(item.layout ? { layout: item.layout } : {}),
          ...(item.wireframe ? { wireframe: item.wireframe } : {}),
          ...(item.check ? { check: item.check } : {}),
          ...(item.reviewerRoles?.length ? { reviewerRoles: item.reviewerRoles } : {})
        });
        if (item.status === 'resolved' && moved.status !== 'resolved') await project.change(moved.ref, { action: 'done' });
        await kept.remove(item.ref);
      }
    };
    try {
      const locks = win.navigator.locks as LockManager | undefined;
      await (locks ? locks.request('luci.feedback.move', move) : move());
    } catch (err) {
      console.warn('Luci: failed to migrate offline notes to bridge:', err);
    }
  };
  if (connected) await moveBrowserNotes(backend);

  /**
   * Check again (the person started luci serve or allowed the address): switch to the project when it
   * answers. `keep` says whether the open mode stays as it is, for a Layout plan that would be lost with it.
   */
  const connect = async (keep = () => false): Promise<string | null> => {
    const asked = current;
    const h = await bridgeReachable(bridge, { attempts: 1 });
    connectNote = noteFor(h);
    if (!(h.ok && h.initialized)) return connectNote;
    connected = true;
    health = h;
    const bridgeB = wrapBackendWithBlinkSync(bridgeBackend(bridge, undefined, figmaToken));
    await moveBrowserNotes(bridgeB);
    backend = bridgeB;
    startOnSpec();
    startUpdateBanner();
    // Another mode may have opened while it checked: that one still has the browser's notes
    if (current !== asked || !keep()) show(mode);
    return null;
  };

  let specWatcher: SpecWatcherHandle | null = null;
  let blinkView: BlinkChangesViewData | undefined;
  let blinkEditTrackingActive: boolean | undefined;
  const blinkEditTrackingListeners = new Set<(active: boolean | undefined) => void>();
  const setBlinkEditTrackingActive = (next: boolean | undefined) => {
    blinkEditTrackingActive = next;
    for (const listener of blinkEditTrackingListeners) listener(next);
  };
  let blinkSupported: boolean | undefined;
  const blinkSupportedListeners = new Set<(supported: boolean | undefined) => void>();
  const setBlinkSupported = (next: boolean | undefined) => {
    blinkSupported = next;
    for (const listener of blinkSupportedListeners) listener(next);
  };
  let onSpecUi: OnSpecHandle | null = null;
  // The Blink button on every mode's bar: On spec works out what it shows
  let blinkButton: BlinkButtonState = { count: 0, checking: false, open: false };
  const blinkButtonListeners = new Set<() => void>();
  const setBlinkButton = (next: BlinkButtonState) => {
    blinkButton = next;
    for (const listener of blinkButtonListeners) listener();
  };
  let pillRoom = 0;
  let specChecking = false;
  let blinkChecking: 'turn' | 'preview' | null = null;
  const syncChecking = () => onSpecUi?.update({ checking: blinkChecking === 'turn' ? 'turn' : specChecking || blinkChecking ? 'other' : undefined });
  let currentCapture: ToolbarHandle | null = null;
  let pendingFigmaPick: FigmaPickRequest | null = null;
  let figmaLayerSizes: FigmaPanelData['layerSizes'] = {};
  let updateBanner: UpdateBannerHandle | null = null;
  let onSpecState: SpecTaskState = {
    version: 1,
    taskKey: 'default',
    updatedAt: new Date().toISOString(),
    widths: [...DEFAULT_SPEC_WIDTHS],
    components: []
  };
  let onSpecSettings: Required<OnSpecConfig> = { blockDone: true, hoverBadge: false };
  let onSpecProfile: { role: ReviewerRole; saved: boolean } = { role: 'Designer', saved: false };

  const buildUpdatesBridge = (): UpdatesBridge | undefined => {
    if (!connected || !backend.getUpdates || !backend.checkUpdates || !backend.setUpdateSettings || !backend.applyUpdate) {
      return undefined;
    }
    const b = backend;
    return {
      getStatus: async () => {
        const s = await b.getUpdates!();
        updateBanner?.update(s);
        return s;
      },
      checkNow: async () => {
        const s = await b.checkUpdates!();
        updateBanner?.update(s);
        return s;
      },
      setSettings: async (patch) => {
        const s = await b.setUpdateSettings!(patch);
        updateBanner?.update(s);
        return s;
      },
      applyUpdate: async () => b.applyUpdate!()
    };
  };

  const stopUpdateBanner = () => {
    updateBanner?.destroy();
    updateBanner = null;
  };

  const startUpdateBanner = () => {
    stopUpdateBanner();
    const updatesBridge = buildUpdatesBridge();
    if (!updatesBridge) return;
    const banner = mountUpdateBanner({ doc, bridge: updatesBridge });
    updateBanner = banner;
    void updatesBridge.getStatus().then(status => {
      if (updateBanner === banner) banner.update(status);
    }).catch(() => undefined);
  };

  const toBlinkView = (st: BlinkWatcherState): BlinkChangesViewData => ({
    enabled: readBlinkSettings(storage).sideEffectCheck,
    supported: st.supported,
    disconnected: st.disconnected,
    editTrackingActive: st.editTrackingActive,
    classification: st.classification,
    peekStylesByKey: st.peekStylesByKey,
    preview: Boolean(st.preview),
    pushedBack
  });

  // Push back: the open notes of side effects the person sent back (shown on their rows), closed once undone
  let pushedBack: string[] = [];
  let openPushBacks: FeedbackItem[] = [];
  const noteReloads = new Set<() => void>();
  // Seen undone, until the result of that turn is there: the way back is what the person asked for then
  const undonePushBacks = new Map<string, FeedbackItem>();
  let lastBlinkResult: BlinkWatcherState['classification'] = null;
  const readPushBacks = async (): Promise<FeedbackItem[]> =>
    (await backend.list()).filter(i => i.pushBack && OPEN_STATUSES.includes(i.status));
  syncPushBacks = async () => {
    if (!connected) return;
    const open = await readPushBacks().catch(() => null);
    if (!open) return;
    openPushBacks = open;
    pushedBack = open.map(i => i.pushBack!.changeId);
    if (blinkView && blinkView.pushedBack?.join() !== pushedBack.join()) {
      blinkView = { ...blinkView, pushedBack };
      onSpecUi?.update({ blink: blinkView });
    }
  };
  const isDark = () => Boolean(win.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const elementText = (selector: string): string | null =>
    querySelectorDeep(doc, selector)?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 200) ?? null;
  const closeUndonePushBacks = async (page: { route: string; width: number; elements: readonly PushBackElementNow[] }, lastEditOfClosedTurn: () => Promise<number | null>): Promise<void> => {
    // Layout shows planned values on the page, not what the code has
    if (!openPushBacks.length || mode === 'layout') return;
    const byKey = new Map(page.elements.map(e => [e.structuralKey, e]));
    const isUndone = (i: FeedbackItem) => i.page.route === page.route && Math.abs(i.pushBack!.view.width - page.width) < 2 && i.pushBack!.view.dark === isDark()
      && isPushBackUndone(i.pushBack!, byKey, elementText);
    const undone = openPushBacks.filter(isUndone).map(i => i.id);
    for (const i of openPushBacks) if (undone.includes(i.id)) undonePushBacks.set(i.id, i); else undonePushBacks.delete(i.id);
    if (!undone.length) return;
    // While the agent works it can still change it again: the read at the end of its turn decides
    const editedAt = await lastEditOfClosedTurn();
    if (editedAt === null) return;
    // Another tab, the person or an earlier read may have closed it since. Without an edit after the note, the app
    // itself shows the old value now: a view the person opened, for example
    const still = (await readPushBacks().catch(() => [])).filter(i => undone.includes(i.id) && Date.parse(i.createdAt) < editedAt);
    for (const i of still) await backend.change(i.ref, { action: 'done' }).catch(() => undefined);
    if (!still.length) await syncPushBacks();
    for (const reload of noteReloads) reload();
  };
  const pushBack = async (request: PushBackRequest): Promise<PushBackOutcome> => {
    const first = request.items[0]!;
    const el = querySelectorDeep(doc, first.selector);
    const described = el ? await describeTarget(el, backend.resolveFrames ? { serverResolve: backend.resolveFrames } : {}).catch(() => null) : null;
    const input: PushBackInput = {
      page: { url: win.location.href, title: doc.title, ...(described?.pageSource ? { source: described.pageSource } : {}) },
      target: { ...(described?.target ?? { kind: 'element', element: request.name }), selector: first.selector },
      name: request.name,
      pushBack: {
        changeId: request.changeId,
        reason: request.reason,
        ...(request.file ? { file: request.file } : {}),
        changes: request.changes,
        elements: request.items.map(i => {
          const text = i.changedInside ? null : elementText(i.selector);
          return { key: i.key, selector: i.selector, ...(i.component ? { component: i.component } : {}), ...(text === null ? {} : { text }), ...(i.changes.length ? { changes: i.changes } : {}), ...(i.inside ? { inside: i.inside } : {}), ...(i.insideUnsure ? { insideUnsure: true } : {}) };
        }),
        keep: request.keep,
        view: { width: win.innerWidth, dark: isDark() }
      }
    };
    try {
      if (!backend.pushBack) throw new Error('not connected');
      const note = await backend.pushBack(input);
      pushedBack = [...pushedBack, note.pushBack!.changeId];
      await notesChanged();
      for (const reload of noteReloads) reload();
      return { state: 'sent' };
    } catch {
      const text = formatPushBackPrompt(pushBackNote(input));
      return (await copyToClipboard(doc, text).catch(() => false)) ? { state: 'copied' } : { state: 'failed', text };
    }
  };

  const stopBlinkWatcher = () => {
    blinkWatcher?.stop();
    blinkWatcher = null;
    blinkView = undefined;
    blinkChecking = null;
    onSpecUi?.update({ blink: undefined });
    syncChecking();
  };

  const startBlink = async () => {
    if (!connected || !backend.getBlinkContext || !backend.getBlinkRecords || !backend.postBlinkContext || !backend.postBlinkSummary) {
      stopBlinkWatcher();
      return;
    }
    if (!readBlinkSettings(storage).sideEffectCheck) {
      stopBlinkWatcher();
      if (blinkSupported === undefined) {
        void backend.getBlinkContext().then(ctx => {
          setBlinkEditTrackingActive(ctx.editTracking.active);
          setBlinkSupported(ctx.supported && detectPageReactViteMarkers(doc).supported);
        }).catch(() => undefined);
      }
      return;
    }
    blinkWatcher?.stop();
    const blinkResolver = resolverFor(doc, backend.resolveFrames);
    const watcher = startBlinkWatcher({
      doc,
      ...(health.project ? { projectDir: health.project } : {}),
      getFrameworkDetails: (el) => frameworkDetails(el, blinkResolver),
      getAnnotations: async () => {
        const items = await backend.list().catch(() => []);
        const currentRoute = routeOf(win.location.href);
        // A pushed back side effect is a note too, but it asks to undo something: nobody asked for that change
        const openOnRoute = items.filter(i => OPEN_STATUSES.includes(i.status) && i.page.route === currentRoute && !i.pushBack);
        if (openOnRoute.length === 0) return null;
        const annotatedSelectors = openOnRoute.map(i => i.target.selector).filter(Boolean);
        if (annotatedSelectors.length === 0) return null;
        const first = openOnRoute[0]!;
        const annotatedName = first.target.components?.at(-1) || first.target.element || '';
        return { annotatedSelectors, annotatedName };
      },
      bridge: {
        getBlinkContext: () => backend.getBlinkContext!(),
        getBlinkRecords: () => backend.getBlinkRecords!(),
        postBlinkContext: (req) => backend.postBlinkContext!(req),
        postBlinkSummary: (summary) => backend.postBlinkSummary!(summary)
      },
      // Why the Changes tab reset or came back, in the browser console
      log: (message) => console.info(message),
      onUpdate: (st) => {
        if (!st.preview && st.classification && st.classification !== lastBlinkResult) {
          lastBlinkResult = st.classification;
          undonePushBacks.clear();
        }
        setBlinkEditTrackingActive(st.editTrackingActive);
        setBlinkSupported(st.supported);
        if (!readBlinkSettings(storage).sideEffectCheck) return;
        blinkView = toBlinkView(st);
        onSpecUi?.update({ blink: blinkView });
      },
      onRead: (read, lastEditOfClosedTurn) => { void closeUndonePushBacks(read, lastEditOfClosedTurn); },
      getUndoneChanges: () => [...undonePushBacks.values()].flatMap(i => i.pushBack!.elements.flatMap(e => [{ key: e.key, changes: [...i.pushBack!.changes, ...(e.changes ?? [])] }, ...(e.inside ?? [])])),
      onChecking: (check) => { blinkChecking = check; syncChecking(); }
    });
    blinkWatcher = watcher;
    await syncPushBacks();
    await watcher.run();
  };

  const stopOnSpec = () => {
    specWatcher?.stop();
    specWatcher = null;
    stopBlinkWatcher();
    onSpecUi?.destroy();
    onSpecUi = null;
    specChecking = false;
    setBlinkButton({ count: 0, checking: false, open: false });
  };

  const loadRuleFiles = async (): Promise<SpecRuleFile[]> => {
    if (!backend.listCaptures || !backend.readCapture) return [];
    const [listed, figmaSnap] = await Promise.all([
      backend.listCaptures(),
      backend.getFigma?.().catch(() => null) ?? Promise.resolve(null)
    ]);
    const figmaByRule = new Map(
      (figmaSnap?.status.matchedRules ?? []).map(m => [m.ruleFile.replace(/^\.luci\/design\//, ''), m])
    );
    const unconfirmedTokens = figmaSnap
      ? Object.values(figmaSnap.tokens)
          .filter(t => t.status === 'new-pending' || t.status === 'unclear' || t.status === 'orphaned')
          .map(t => `--${t.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`)
      : [];
    const componentFiles = listed.filter(f => f.scope === 'component' || f.scope === 'section' || f.scope === 'system');
    const out: SpecRuleFile[] = [];
    for (const f of componentFiles) {
      try {
        const markdown = await backend.readCapture(f.file);
        const figmaMatch = figmaByRule.get(f.file);
        const mdOrigin = /^origin:\s*([a-z-]+)\b/m.exec(markdown)?.[1];
        const isFigma = Boolean(figmaMatch) || mdOrigin === 'figma' || (!mdOrigin && /^figma-com\./i.test(f.file));
        const variantBindings = isFigma
          ? Object.values(figmaSnap?.layers ?? {})
              .filter(l => l.match?.rule === f.file && l.status === 'matched' && l.match.code?.selector)
              .map(l => ({
                fileKey: l.fileKey,
                nodeId: l.nodeId,
                selector: l.match!.code!.selector!
              }))
          : [];
        out.push({
          file: f.file,
          scope: f.scope,
          name: f.name || f.file,
          type: f.type || 'component',
          markdown,
          ...(isFigma ? {
            origin: 'figma' as const,
            ...(figmaMatch ? {
              figmaStatus: figmaMatch.status,
              ...(figmaMatch.selector ? { figmaSelector: figmaMatch.selector } : {}),
              ...(figmaMatch.component && !/^[.#\[]|[>+~:]|\s/.test(figmaMatch.component) ? { figmaComponent: figmaMatch.component } : {})
            } : {}),
            ...(variantBindings.length ? { variantBindings } : {}),
            ...(unconfirmedTokens.length ? { unconfirmedTokens } : {})
          } : mdOrigin ? { origin: mdOrigin as SpecRuleFile['origin'] } : {})
        });
      } catch {
        // skip unreadable rule file
      }
    }
    return out;
  };

  const startOnSpec = () => {
    stopOnSpec();
    if (!connected || !backend.getSpec || !backend.saveSpecVerdicts) return;

    const showSaved = (snap: Awaited<ReturnType<NonNullable<typeof backend.saveSpecVerdicts>>>) => {
      onSpecState = snap.state;
      onSpecSettings = snap.settings;
      onSpecUi?.update({
        state: snap.state,
        rulesMeta: snap.rulesMeta,
        report: snap.report,
        settings: snap.settings
      });
    };
    const watcher = startSpecWatcher({
      doc,
      loadRules: loadRuleFiles,
      onChecking: (checking) => { specChecking = checking; syncChecking(); },
      existingVerdicts: () => onSpecState.components,
      ...(health.project ? { projectDir: health.project } : {}),
      ...(backend.getBlinkRecords ? { getEditRecords: async () => (blinkEditTrackingActive === false ? null : backend.getBlinkRecords!()) } : {}),
      onChecked: (lastCheckedAt) => {
        // The answer also has what other tabs saved
        void backend.saveSpecVerdicts?.({ components: [], lastCheckedAt }).then(showSaved).catch(() => undefined);
      },
      onVerdicts: (components: SpecComponent[], widths: number[], meta: { replace?: boolean; page: string; lastCheckedAt: string }) => {
        void backend.saveSpecVerdicts?.({ components, widths, ...meta }).then(showSaved).catch(() => undefined);
      }
    });
    specWatcher = watcher;

    const ui = mountOnSpec({
      doc,
      initial: {
        state: onSpecState,
        rulesMeta: {},
        report: '',
        settings: onSpecSettings,
        profile: onSpecProfile,
        ...(blinkView ? { blink: blinkView } : {}),
        loading: true,
        toolbarClosed: !current
      },
      callbacks: {
        onExcuse: async ({ componentId, reason, role }) => {
          if (!backend.excuseSpec) return;
          const snap = await backend.excuseSpec({ componentId, reason, role });
          onSpecState = snap.state;
          ui.update({ state: snap.state, rulesMeta: snap.rulesMeta, report: snap.report, settings: snap.settings });
        },
        onUpdateRule: async ({ componentId, ruleFile, selector, role }) => {
          if (!backend.updateSpecRule) return;
          const el = doc.querySelector(selector);
          if (!el) throw new Error(`Could not find ${selector} on this page.`);
          const markdown = await captureElementRuleMarkdown(el, doc);
          if (!markdown) throw new Error(`Could not capture ${selector} to update its rule.`);
          const snap = await backend.updateSpecRule({ componentId, ruleFile, markdown, role });
          onSpecState = snap.state;
          ui.update({ state: snap.state, rulesMeta: snap.rulesMeta, report: snap.report, settings: snap.settings });
        },
        onSendBack: async ({ componentId, note, role }) => {
          if (!backend.sendBackSpec) return;
          const snap = await backend.sendBackSpec({ componentId, ...(note ? { note } : {}), role });
          onSpecState = snap.state;
          ui.update({ state: snap.state, rulesMeta: snap.rulesMeta, report: snap.report, settings: snap.settings });
        },
        onMarkReviewed: async ({ ruleFile, role }) => {
          if (!backend.markRuleReviewed) return;
          const res = await backend.markRuleReviewed({ ruleFile, role });
          ui.update({ rulesMeta: res.rulesMeta, report: res.report });
        },
        onAddRule: async ({ component }) => {
          if (!backend.saveCapture) return;
          const el = doc.querySelector(component.selector);
          if (!el) throw new Error(`Could not find ${component.selector} on this page.`);
          const markdown = await captureElementRuleMarkdown(el, doc);
          if (!markdown) throw new Error(`Could not capture ${component.selector}.`);
          const parsed = readComponentFile(markdown);
          if (!parsed.ok) throw new Error(parsed.error);
          const fileName = captureFileName(parsed.value.meta);
          const saved = await backend.saveCapture(fileName, markdown);
          watcher.bindRule(component.selector, saved.path);
          await watcher.run({ forceAll: true });
          return { ruleFile: saved.path };
        },
        onRemoveRule: async ({ ruleFile, selector }) => {
          if (!backend.deleteCapture) return;
          const fileName = ruleFile.replace(/^\.luci\/design\//, '');
          const del = await backend.deleteCapture(fileName);
          watcher.unbindRule(selector, ruleFile);
          const figmaSnap = await backend.getFigma?.().catch(() => null);
          if (figmaSnap?.layerSizes) figmaLayerSizes = figmaSnap.layerSizes;
          await watcher.run({ forceAll: true });
          const latestSpec = await backend.getSpec?.().catch(() => null);
          if (latestSpec) {
            onSpecState = latestSpec.state;
            onSpecSettings = latestSpec.settings;
          }
          ui.update({
            state: latestSpec?.state ?? onSpecState,
            ...(latestSpec?.rulesMeta ? { rulesMeta: latestSpec.rulesMeta } : {}),
            ...(latestSpec?.report !== undefined ? { report: latestSpec.report } : {}),
            ...(latestSpec?.settings ? { settings: latestSpec.settings } : {}),
            ...(figmaSnap ? { figma: { status: figmaSnap.status, questions: figmaSnap.questions, pendingDiff: figmaSnap.pendingDiff, layerSizes: figmaLayerSizes } } : {})
          });
          return del.undo ? { undo: { ...del.undo, ...(selector ? { selector } : {}) } } : undefined;
        },
        onRestoreRule: async (undo) => {
          if (!backend.restoreCapture) return;
          await backend.restoreCapture(undo);
          if (undo.selector) {
            watcher.bindRule(undo.selector, `.luci/design/${undo.fileName.replace(/^\.luci\/design\//, '')}`);
          }
          const figmaSnap = await backend.getFigma?.().catch(() => null);
          if (figmaSnap?.layerSizes) figmaLayerSizes = figmaSnap.layerSizes;
          await watcher.run({ forceAll: true });
          const latestSpec = await backend.getSpec?.().catch(() => null);
          if (latestSpec) {
            onSpecState = latestSpec.state;
            onSpecSettings = latestSpec.settings;
          }
          ui.update({
            state: latestSpec?.state ?? onSpecState,
            ...(latestSpec?.rulesMeta ? { rulesMeta: latestSpec.rulesMeta } : {}),
            ...(latestSpec?.report !== undefined ? { report: latestSpec.report } : {}),
            ...(latestSpec?.settings ? { settings: latestSpec.settings } : {}),
            ...(figmaSnap ? { figma: { status: figmaSnap.status, questions: figmaSnap.questions, pendingDiff: figmaSnap.pendingDiff, layerSizes: figmaLayerSizes } } : {})
          });
        },
        onCheckNow: async () => {
          await watcher.run({ forceAll: true });
        },
        onSaveRole: async (role) => {
          if (!backend.setUserRole) return;
          const saved = await backend.setUserRole(role);
          onSpecProfile = saved;
          ui.update({ profile: saved });
        },
        onOverrideFigmaRule: async ({ ruleFile, part, property, localValue, reason, role }) => {
          if (!backend.overrideFigmaRule) return;
          const res = await backend.overrideFigmaRule({ ruleFile, part, property, localValue, reason, role });
          const figmaSnap = await backend.getFigma?.().catch(() => null);
          if (figmaSnap?.layerSizes) figmaLayerSizes = figmaSnap.layerSizes;
          await watcher.run({ forceAll: true });
          ui.update({
            rulesMeta: res.rulesMeta,
            report: res.report,
            ...(figmaSnap ? { figma: { status: figmaSnap.status, questions: figmaSnap.questions, pendingDiff: figmaSnap.pendingDiff, layerSizes: figmaLayerSizes } } : {})
          });
        },
        onAnswerFigmaQuestion: async (input) => {
          if (!backend.answerFigmaQuestion) return;
          const res = await backend.answerFigmaQuestion(input);
          const diffRes = await backend.getFigmaDiff?.().catch(() => null);
          if (res.layerSizes) figmaLayerSizes = res.layerSizes;
          await watcher.run({ forceAll: true });
          ui.update({
            rulesMeta: res.rulesMeta,
            report: res.report,
            figma: {
              status: res.status,
              questions: res.questions,
              pendingDiff: diffRes?.pendingDiff ?? null,
              layerSizes: figmaLayerSizes
            }
          });
        },
        onDecideFigmaDiff: async (input) => {
          if (!backend.decideFigmaDiff) return;
          const res = await backend.decideFigmaDiff(input);
          const qRes = await backend.getFigmaQuestions?.().catch(() => null);
          if (res.layerSizes) figmaLayerSizes = res.layerSizes;
          await watcher.run({ forceAll: true });
          ui.update({
            rulesMeta: res.rulesMeta,
            report: res.report,
            figma: {
              status: res.status,
              questions: qRes?.questions ?? [],
              pendingDiff: res.pending,
              layerSizes: figmaLayerSizes
            }
          });
        },
        onChangeFigmaMatch: async (input) => {
          if (!backend.changeFigmaMatch) return;
          const res = await backend.changeFigmaMatch(input);
          const figmaSnap = await backend.getFigma?.().catch(() => null);
          if (figmaSnap?.layerSizes) figmaLayerSizes = figmaSnap.layerSizes;
          await watcher.run({ forceAll: true });
          ui.update({
            rulesMeta: res.rulesMeta,
            report: res.report,
            ...(figmaSnap ? { figma: { status: figmaSnap.status, questions: figmaSnap.questions, pendingDiff: figmaSnap.pendingDiff, layerSizes: figmaLayerSizes } } : {})
          });
        },
        onStartFigmaPicker: (req) => {
          const prevMode = mode;
          const restoreMode = () => {
            if (prevMode !== 'capture' && mode === 'capture') {
              show(prevMode);
            }
          };
          const wrapped: FigmaPickRequest = {
            ...req,
            onConfirm: async (selector, match) => {
              await req.onConfirm(selector, match);
              restoreMode();
            },
            onCancel: () => {
              req.onCancel?.();
              restoreMode();
            }
          };
          if (mode !== 'capture' || !currentCapture) {
            pendingFigmaPick = wrapped;
            show('capture');
          } else {
            currentCapture.startFigmaPick(wrapped);
          }
        },
        onCancelFigmaPicker: () => {
          pendingFigmaPick = null;
          currentCapture?.cancelFigmaPick();
        },
        onKeepChanges: async () => {
          if (blinkWatcher) await blinkWatcher.keepChanges();
        },
        onPushBack: pushBack,
        verdictForElement: (el) => watcher.verdictForElement(el),
        onBlinkButton: setBlinkButton,
        onPillRoom: (px) => { pillRoom = px; if (current) applyPlace(current.host); },
        onPillClosedByKey: () => current?.host.shadowRoot?.querySelector<HTMLElement>('[data-action="blink"]')?.focus()
      },
      seenStore: storage
    });
    onSpecUi = ui;
    if (current) applyPlace(current.host);

    void Promise.all([
      backend.getSpec().catch(() => null),
      backend.getUserProfile?.().catch(() => null) ?? Promise.resolve(null),
      backend.getFigma?.().catch(() => null) ?? Promise.resolve(null)
    ]).then(([snap, prof, figmaSnap]) => {
      if (onSpecUi !== ui) return;
      if (snap) {
        onSpecState = snap.state;
        onSpecSettings = snap.settings;
      }
      if (prof) onSpecProfile = prof;
      if (figmaSnap?.layerSizes) figmaLayerSizes = figmaSnap.layerSizes;
      ui.update({
        ...(snap ? { state: snap.state, rulesMeta: snap.rulesMeta, report: snap.report, settings: snap.settings } : {}),
        ...(prof ? { profile: prof } : {}),
        ...(figmaSnap ? { figma: { status: figmaSnap.status, questions: figmaSnap.questions, pendingDiff: figmaSnap.pendingDiff, layerSizes: figmaLayerSizes } } : {})
      });
      void Promise.allSettled([watcher.run(), startBlink()]).then(() => ui.update({ loading: false }));
    });
  };

  let session: KeyValue | null = null;
  try { session = win.sessionStorage; } catch { /* not available */ }
  let mode: Mode = options.mode ?? ((session?.getItem(KEYS.mode) as Mode | null) ?? 'feedback');
  let current: { host: HTMLElement; destroy(): void } | null = null;
  let launcher: HTMLElement | null = null;

  const removeLauncher = () => { launcher?.remove(); launcher = null; };
  const showLauncher = () => {
    removeLauncher();
    onSpecUi?.update({ toolbarClosed: true });
    launcher = doc.createElement(LAUNCHER_TAG);
    launcher.setAttribute(LUCI_UI_ATTRIBUTE, '');
    const root = launcher.attachShadow({ mode: 'open' });
    // Luci's head in a Ginger circle: the 48 px menu button (the brand kit, On-page toolbar), in the
    // corner of the bar's place, where the bar grows from
    root.innerHTML = `<style>${TOKENS_CSS}${ANIMATIONS_CSS}
      button{position:fixed;${cornerCss(place, 48)};z-index:2147483647;display:flex;align-items:center;justify-content:center;width:48px;height:48px;padding:0;border:0;
        border-radius:var(--luci-radius-full);background:var(--luci-color-primary);cursor:pointer;box-shadow:var(--luci-shadow-float);transition:background-color var(--luci-motion-fast)}
      button:hover{background:var(--luci-color-primary-hover)}
      button:focus:not(:focus-visible){outline:none}
      button:focus-visible{outline:2px solid var(--luci-color-focus);outline-offset:2px}
      button span{display:block;width:38px;line-height:0} svg{display:block;width:100%;height:auto}
      @media (prefers-reduced-motion: reduce){button{transition:none}}
    </style><button type="button" data-action="open-luci" aria-label="${COPY.devToolbar.open}" title="${COPY.devToolbar.open}"><span>${mascotSvg('head')}</span></button>`;
    const button = root.querySelector('button')!;
    button.style.cursor = 'grab';
    button.style.touchAction = 'none';
    /*
     * The button moves on its own, without opening the bar (user request, 2026-11-15): 4 px before a
     * press counts as a drag, so a click still opens it. Dropped, it takes the nearest corner, which is
     * also where the bar will grow from (they share one place).
     */
    let press: { id: number; x0: number; y0: number; rect: DOMRect; moved: boolean } | null = null;
    let moved = false;
    const move = (e: PointerEvent) => {
      const p = press;
      if (!p || e.pointerId !== p.id) return;
      if (!p.moved && !(e.buttons & 1)) { release(); return; }
      const dx = e.clientX - p.x0, dy = e.clientY - p.y0;
      if (!p.moved && Math.hypot(dx, dy) < 4) return;
      if (!p.moved) { p.moved = true; button.setPointerCapture?.(e.pointerId); button.style.cursor = 'grabbing'; }
      const left = clamp(p.rect.left + dx, EDGE, win.innerWidth - EDGE - p.rect.width);
      const top = clamp(p.rect.top + dy, EDGE, win.innerHeight - EDGE - p.rect.height);
      Object.assign(button.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
    };
    const up = (e: PointerEvent) => {
      const p = press;
      if (!p || e.pointerId !== p.id) return;
      release();
      if (!p.moved) return;
      moved = true;
      win.setTimeout(() => { moved = false; }, 0);
      const r = button.getBoundingClientRect();
      const vw = win.innerWidth, vh = win.innerHeight;
      const h = r.left + r.width / 2 < vw / 2 ? 'left' : 'right';
      const v = r.top + r.height / 2 < vh / 2 ? 'top' : 'bottom';
      place = { h, v, x: Math.round(h === 'left' ? r.left : vw - r.right), y: Math.round(v === 'top' ? r.top : vh - r.bottom) };
      // Anchored to that corner from now on (so it keeps its place when the window resizes)
      Object.assign(button.style, { left: '', top: '', right: '', bottom: '', cursor: 'grab', [h]: `${place.x}px`, [v]: `${place.y}px`,
        [h === 'left' ? 'right' : 'left']: 'auto', [v === 'top' ? 'bottom' : 'top']: 'auto' });
      writeUiPrefs(doc, { ...readUiPrefs(doc), devPlace: place, dock: h });
    };
    const release = () => {
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', up, true);
      doc.removeEventListener('pointercancel', up, true);
      press = null;
    };
    button.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      press = { id: e.pointerId, x0: e.clientX, y0: e.clientY, rect: button.getBoundingClientRect(), moved: false };
      doc.addEventListener('pointermove', move, true);
      doc.addEventListener('pointerup', up, true);
      doc.addEventListener('pointercancel', up, true);
    });
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      // The click that ends a drag only drops the button
      if (moved) { moved = false; return; }
      show(mode, { grow: true });
    });
    doc.documentElement.appendChild(launcher);
  };

  const reducedMotion = () => { try { return win.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
  /** The bar grows out of the launcher's corner (opacity and transform only, the brand kit's motion rules). */
  const grow = (host: HTMLElement) => {
    const bar = host.shadowRoot?.querySelector<HTMLElement>('.bar');
    if (!bar || reducedMotion() || typeof bar.animate !== 'function') return;
    const origin = `${place.h} ${place.v}`;
    bar.animate([
      { opacity: 0, transform: `translateY(${place.v === 'top' ? -8 : 8}px) scale(0.3)`, transformOrigin: origin },
      { opacity: 1, transform: 'none', transformOrigin: origin }
    ], { duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
  };

  /** Put a mode's host in the bar's place, kept inside the window. */
  const applyPlace = (host: HTMLElement) => {
    const bar = host.shadowRoot?.querySelector<HTMLElement>('.bar');
    const x = clamp(place.x, EDGE, win.innerWidth - EDGE - (bar?.offsetWidth ?? 0));
    const y = clamp(place.y, EDGE, win.innerHeight - EDGE - (bar?.offsetHeight ?? 0));
    // On spec's host gets the same place: its result pill sits beside the bar and moves with it
    for (const h of onSpecUi ? [host, onSpecUi.host] : [host]) {
      h.setAttribute('data-h', place.h);
      h.setAttribute('data-v', place.v);
      h.style.setProperty('--luci-x', `${x}px`);
      h.style.setProperty('--luci-y', `${y}px`);
    }
    if (!bar?.offsetHeight) return;
    // The bar's real height (it takes two rows on a phone), and the result pill beside it: cards open just past them
    host.style.setProperty('--luci-bar-h', `${bar.offsetHeight + pillRoom}px`);
    host.style.setProperty('--luci-pill-room', `${pillRoom}px`);
    onSpecUi?.host.style.setProperty('--luci-bar-h', `${bar.offsetHeight}px`);
    onSpecUi?.host.style.setProperty('--luci-bar-w', `${bar.offsetWidth}px`);
  };
  /** Place the host again whenever its bar changes size (a tool appears, the window narrows). */
  let barWatch: ResizeObserver | null = null;
  const watchBar = (host: HTMLElement) => {
    barWatch?.disconnect();
    barWatch = null;
    const bar = host.shadowRoot?.querySelector<HTMLElement>('.bar');
    const RO = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (!bar || !RO) return;
    barWatch = new RO(() => { if (current?.host === host) applyPlace(host); });
    barWatch.observe(bar);
  };

  /*
   * Dragging: by the bar's own background, a separator or Luci's head (higher threshold for
   * buttons, so a click on Luci always opens the menu without being intercepted as a drag).
   * While it moves it keeps its corner; dropped, it takes the nearest one, so its cards open on
   * the side with room.
   */
  let drag: { id: number; x0: number; y0: number; rect: DOMRect; bar: HTMLElement; host: HTMLElement; moved: boolean; isBtn: boolean } | null = null;
  let justMoved = false;
  const stopDrag = () => {
    doc.removeEventListener('pointermove', dragMove, true);
    doc.removeEventListener('pointerup', dragEnd, true);
    doc.removeEventListener('pointercancel', dragEnd, true);
    drag?.host.removeAttribute('data-moving');
    drag = null;
  };
  const dragMove = (e: PointerEvent) => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    if (!d.moved && !(e.buttons & 1)) { stopDrag(); return; }
    const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    const threshold = d.isBtn ? 14 : 4;
    if (!d.moved && Math.hypot(dx, dy) < threshold) return;
    if (!d.moved) {
      d.moved = true;
      d.bar.setPointerCapture?.(e.pointerId);
      d.host.setAttribute('data-moving', '');
    }
    const left = clamp(d.rect.left + dx, EDGE, win.innerWidth - EDGE - d.rect.width);
    const top = clamp(d.rect.top + dy, EDGE, win.innerHeight - EDGE - d.rect.height);
    place = {
      ...place,
      x: place.h === 'left' ? left : win.innerWidth - left - d.rect.width,
      y: place.v === 'top' ? top : win.innerHeight - top - d.rect.height
    };
    applyPlace(d.host);
  };
  const dragEnd = (e: PointerEvent) => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    stopDrag();
    if (!d.moved) return;
    // The click that ends a drag is not a click on Luci's head
    justMoved = true;
    win.setTimeout(() => { justMoved = false; }, 0);
    const r = d.bar.getBoundingClientRect();
    const vw = win.innerWidth, vh = win.innerHeight;
    const h = r.left + r.width / 2 < vw / 2 ? 'left' : 'right';
    const v = r.top + r.height / 2 < vh / 2 ? 'top' : 'bottom';
    place = { h, v, x: Math.round(h === 'left' ? r.left : vw - r.right), y: Math.round(v === 'top' ? r.top : vh - r.bottom) };
    applyPlace(d.host);
    writeUiPrefs(doc, { ...readUiPrefs(doc), devPlace: place, dock: h });
  };
  const draggable = (host: HTMLElement) => {
    const root = host.shadowRoot;
    if (!root) return;
    root.addEventListener('pointerdown', (ev) => {
      const e = ev as PointerEvent;
      const t = e.composedPath()[0] as Element | undefined;
      const bar = t?.closest?.('.bar') as HTMLElement | null;
      if (e.button !== 0 || !t || !bar || (t !== bar && !t.closest('.menu-btn, .bar-sep, .brand'))) return;
      const isBtn = Boolean(t.closest('.menu-btn'));
      drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, rect: bar.getBoundingClientRect(), bar, host, moved: false, isBtn };
      doc.addEventListener('pointermove', dragMove, true);
      doc.addEventListener('pointerup', dragEnd, true);
      doc.addEventListener('pointercancel', dragEnd, true);
    });
    root.addEventListener('click', (e) => {
      if (!justMoved) return;
      justMoved = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);
  };

  // Dock Right or Left (in any menu) puts a dragged bar back in that corner; resizing keeps it inside
  const followPrefs = () => {
    const next = readUiPrefs(doc).devPlace ?? homePlace();
    if (JSON.stringify(next) === JSON.stringify(place)) return;
    place = next;
    if (current) applyPlace(current.host);
    else if (launcher) showLauncher();
  };
  const onResize = () => { if (current) applyPlace(current.host); };
  doc.addEventListener(UI_PREFS_EVENT, followPrefs);
  win.addEventListener('resize', onResize);

  /** The same switch on every mode's bar. */
  const modeSwitch = () => ({ current: mode, modes: MODES, onSelect: (id: string) => show(id as Mode) });
  /** And the same Blink button, while connected to the project. */
  const blinkButtonProps = () => (connected ? {
    blink: {
      get: () => blinkButton,
      subscribe: (fn: () => void) => { blinkButtonListeners.add(fn); return () => { blinkButtonListeners.delete(fn); }; },
      onToggle: () => onSpecUi?.toggle()
    }
  } : {});

  /*
   * One Luci on the page at a time. Another Capture toolbar opening (the extension's) sends the
   * replace signal: the dev toolbar then closes to its launcher, the way its own close does, so Luci's
   * button stays in the corner. Opening the dev toolbar sends the signal itself, which closes the
   * extension's toolbar; while it does (and while its own Capture mounts), it ignores the signal.
   */
  let opening = false;
  const stepAside = () => {
    if (opening || !current) return;
    current.destroy();
    current = null;
    currentCapture = null;
    showLauncher();
  };
  doc.addEventListener(TOOLBAR_REPLACE_EVENT, stepAside);

  const show = (next: Mode, how: { grow?: boolean } = {}) => {
    opening = true;
    try {
      openMode(next, how);
    } finally {
      opening = false;
    }
  };
  const openMode = (next: Mode, how: { grow?: boolean }) => {
    current?.destroy();
    currentCapture = null;
    removeLauncher();
    doc.dispatchEvent(new CustomEvent(TOOLBAR_REPLACE_EVENT));
    mode = next;
    try { session?.setItem(KEYS.mode, mode); } catch { /* not available */ }
    const projectInfo = {
      get: async () => health.project ? { project: health.project, name: health.project.split(/[\\/]/).filter(Boolean).pop(), url: bridge } : null
    };
    const onSpecSettingsBridge: OnSpecSettingsBridge | undefined =
      connected && backend.getSpecSettings && backend.setSpecSettings && backend.getUserProfile && backend.setUserRole
        ? {
            getSettings: async () => {
              const s = await backend.getSpecSettings!();
              onSpecSettings = { blockDone: s.blockDone, hoverBadge: s.hoverBadge };
              onSpecUi?.update({ settings: onSpecSettings });
              return s;
            },
            setSettings: async (patch) => {
              const s = await backend.setSpecSettings!(patch);
              onSpecSettings = { blockDone: s.blockDone, hoverBadge: s.hoverBadge };
              onSpecUi?.update({ settings: onSpecSettings });
              return s;
            },
            getProfile: async () => {
              const p = await backend.getUserProfile!();
              onSpecProfile = p;
              onSpecUi?.update({ profile: p });
              return p;
            },
            setRole: async (role) => {
              const p = await backend.setUserRole!(role);
              onSpecProfile = p;
              onSpecUi?.update({ profile: p });
              return p;
            }
          }
        : undefined;

    const updatesBridge = buildUpdatesBridge();
    const blinkSettings = {
      ...(blinkEditTrackingActive !== undefined ? { editTrackingActive: blinkEditTrackingActive } : {}),
      getEditTrackingActive: () => blinkEditTrackingActive,
      subscribe: (fn: (active: boolean | undefined) => void) => {
        blinkEditTrackingListeners.add(fn);
        return () => { blinkEditTrackingListeners.delete(fn); };
      },
      ...(blinkSupported !== undefined ? { supported: blinkSupported } : {}),
      getSupported: () => blinkSupported,
      subscribeSupported: (fn: (supported: boolean | undefined) => void) => {
        blinkSupportedListeners.add(fn);
        return () => { blinkSupportedListeners.delete(fn); };
      },
      onChange: (next: BlinkClientSettings) => {
        if (!next.sideEffectCheck) stopBlinkWatcher();
        else void startBlink();
      }
    };

    if (mode === 'feedback') {
      current = mountFeedback({
        doc,
        backend,
        ...(connected ? {} : { connectNote, onConnect: () => connect() }),
        onNotesChanged: (reload) => { noteReloads.add(reload); return () => { noteReloads.delete(reload); }; },
        settings: readJson<FeedbackSettings>(storage, KEYS.feedback, DEFAULT_FEEDBACK_SETTINGS),
        onSettingsChange: s => storage.setItem(KEYS.feedback, JSON.stringify(s)),
        modes: modeSwitch(),
        ...blinkButtonProps(),
        projectInfo,
        ...(onSpecSettingsBridge ? { onSpecSettings: onSpecSettingsBridge } : {}),
        blinkSettings,
        ...(updatesBridge ? { updates: updatesBridge } : {}),
        ...(health.lastModifiedAt ? { projectLastModifiedAt: health.lastModifiedAt } : {}),
        store: storage,
        onClose: () => { current = null; showLauncher(); }
      });
    } else if (mode === 'layout') {
      current = mountLayout({
        doc,
        backend,
        modes: modeSwitch(),
        ...blinkButtonProps(),
        ...(connected ? {} : { connectNote, onConnect: async (keep: () => boolean) => { const why = await connect(keep); return why ?? backend; } }),
        projectInfo,
        ...(onSpecSettingsBridge ? { onSpecSettings: onSpecSettingsBridge } : {}),
        blinkSettings,
        ...(updatesBridge ? { updates: updatesBridge } : {}),
        store: storage,
        onClose: () => { current = null; showLauncher(); }
      });
    } else {
      const initFigmaPick = pendingFigmaPick;
      pendingFigmaPick = null;
      const cap = mountToolbar({
        doc,
        settings: readJson<CaptureSettings>(storage, KEYS.capture, {}),
        onSettingsChange: s => storage.setItem(KEYS.capture, JSON.stringify(s)),
        basket: storageBasket(storage),
        modes: modeSwitch(),
        ...blinkButtonProps(),
        store: storage,
        ...(initFigmaPick ? { figmaPick: initFigmaPick } : {}),
        ...(onSpecSettingsBridge ? { onSpecSettings: onSpecSettingsBridge } : {}),
        blinkSettings,
        ...(updatesBridge ? { updates: updatesBridge } : {}),
        ...(backend.saveCapture ? {
          saveToProject: async (fileName: string, markdown: string) => {
            const saved = await backend.saveCapture!(fileName, markdown);
            void specWatcher?.run({ forceAll: true }).then(() => {
              if (!fileName.includes('.collection.') && !fileName.includes('.system.')) {
                onSpecUi?.revealPins();
              }
            });
            return saved;
          }
        } : {}),
        ...(backend.deleteCapture ? {
          unsaveFromProject: async (fileName: string) => {
            const removed = await backend.deleteCapture!(fileName);
            specWatcher?.unbindRule(undefined, fileName);
            void specWatcher?.run({ forceAll: true });
            return removed;
          }
        } : {}),
        onViewOnSpec: (selector?: string) => {
          onSpecUi?.revealPins({ ...(selector ? { selector } : {}), openPopover: true });
        },
        projectInfo,
        // Design check (v0.3): the project's design files, and each difference as a feedback note
        ...(backend.listCaptures && backend.readCapture ? { designs: { list: backend.listCaptures, read: backend.readCapture } } : {}),
        addCheckNotes: (el, notes) => addCheckNotes(backend, doc, el, notes),
        // Automatic design check (v0.4): check again when the page changes; each run goes to the project for the agent
        autoCheck: true,
        ...(backend.saveCheck ? {
          onCheckRun: (run: CheckRun) => {
            specWatcher?.bindRule(run.selector, run.design);
            void specWatcher?.run();
            return backend.saveCheck!(run).catch(() => undefined);
          }
        } : {}),
        // "Use my tokens" (v0.4): the project's own tokens through luci serve, or tokens pasted in this browser
        myTokens: {
          ...(backend.projectTokens ? { project: backend.projectTokens } : {}),
          load: async () => storage.getItem(KEYS.myTokens) ?? '',
          save: async (css: string) => storage.setItem(KEYS.myTokens, css)
        },
        checkNotesWhere: connected ? 'your project' : 'this browser',
        // Capture to rule (v0.3.2): save the capture, then propose a rule that points at it
        ...(backend.saveCapture && backend.proposeRule ? {
          makeRule: async (fileName: string, markdown: string) => {
            await backend.saveCapture!(fileName, markdown);
            void specWatcher?.run({ forceAll: true });
            return backend.proposeRule!(fileName);
          }
        } : {}),
        onClose: () => { current = null; currentCapture = null; showLauncher(); }
      });
      currentCapture = cap;
      current = cap;
    }
    onSpecUi?.update({ toolbarClosed: false });
    // In the bar's place (by its button unless the person dragged it), and draggable
    applyPlace(current.host);
    watchBar(current.host);
    draggable(current.host);
    if (how.grow) grow(current.host);
  };

  show(mode);
  startOnSpec();
  startUpdateBanner();
  return {
    get backend() { return backend; },
    connect,
    mode: () => mode,
    show,
    destroy: () => {
      stopOnSpec();
      stopUpdateBanner();
      doc.removeEventListener(TOOLBAR_REPLACE_EVENT, stepAside);
      doc.removeEventListener(UI_PREFS_EVENT, followPrefs);
      win.removeEventListener('resize', onResize);
      stopDrag();
      barWatch?.disconnect();
      current?.destroy();
      current = null;
      removeLauncher();
    }
  };
}
