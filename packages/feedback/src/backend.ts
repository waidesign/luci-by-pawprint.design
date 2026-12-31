/**
 * Where the toolbar keeps feedback items. With `luci serve` running, in the project (.luci/feedback/,
 * shared with the agent through luci-mcp); otherwise in this browser's storage for the app's address,
 * which still spans pages and reloads (FR26) and still gives the prompt to copy.
 */
import {
  OPEN_STATUSES,
  byRef,
  feedbackItemSchema,
  formatFeedbackPrompt,
  nextRef,
  type pushBackNote,
  routeOf,
  type DesignCheck,
  type DetailLevel,
  type FeedbackIntent,
  type FeedbackItem,
  type FeedbackPriority,
  type LayoutPlan,
  type ReviewerRole,
  type SourceLocation,
  type Wireframe
} from '@luci-dev/format/feedback';
import { askForKey, keyedWrites, type BridgeAccess } from './bridgeKey.js';
import type { ServerResolver } from './react.js';
import type {
  FigmaDiffGroup,
  FigmaDiffItem,
  FigmaLayerEntry,
  FigmaLayerOverride,
  FigmaLayerSizeHint,
  FigmaLayerStatus,
  FigmaMatchHow,
  FigmaPendingDiff,
  FigmaQuestion,
  FigmaQuestionsFile,
  FigmaTokenEntry
} from '@luci-dev/format/figma';
import type {
  BlinkContextGetResponse,
  BlinkContextPostRequest,
  BlinkRecordsResponse,
  BlinkContextPostResponse,
  BlinkSummary,
  CheckRun,
  OnSpecConfig,
  RuleChallengeStatus,
  RuleMeta,
  SpecComponent,
  SpecTaskState
} from '@luci-dev/format/capture';

export interface SpecSnapshot {
  state: SpecTaskState;
  rulesMeta: Record<string, RuleMeta>;
  report: string;
  settings: Required<OnSpecConfig>;
}

export interface FigmaMatchedRuleInfo {
  ruleFile: string;
  layerKey: string;
  label: string;
  fileKey: string;
  nodeId: string;
  status: FigmaLayerStatus;
  how?: FigmaMatchHow;
  component?: string;
  file?: string;
  selector?: string;
  overrides: FigmaLayerOverride[];
}

export interface FigmaStatusInfo {
  filesCount: number;
  framesCount: number;
  layersCount: number;
  tokensCount: number;
  questionsCount: number;
  pendingDiffCount: number;
  overridesCount: number;
  orphanedCount: number;
  waitingCount: number;
  matchedRules: FigmaMatchedRuleInfo[];
}

export interface FigmaBridgeSnapshot {
  status: FigmaStatusInfo;
  questions: FigmaQuestion[];
  pendingDiff: FigmaPendingDiff | null;
  layers: Record<string, FigmaLayerEntry>;
  tokens: Record<string, FigmaTokenEntry>;
  layerSizes?: Record<string, FigmaLayerSizeHint>;
}

export interface RuleUndoData {
  fileName: string;
  markdown: string;
  meta?: RuleMeta;
  figmaLayers?: Record<string, FigmaLayerEntry>;
}

export type FigmaDiffAction = 'accept' | 'reject' | 'keep-override' | 'use-figma' | 'remove-override' | 'rematch' | 'manual' | 'remove-rule' | 'restore-removed' | 'keep-removed';

export interface NewItem {
  page: { url: string; route?: string; title?: string; source?: string };
  target: FeedbackItem['target'];
  comment: string;
  intent: FeedbackIntent;
  priority: FeedbackPriority;
  /** A layout change planned in Layout mode. */
  layout?: LayoutPlan;
  /** A new page sketched in Layout mode. */
  wireframe?: Wireframe;
  /** A difference found by a design check. */
  check?: DesignCheck;
  /** Roles of team reviewers (roles only, never personal names). */
  reviewerRoles?: ReviewerRole[];
}

/** A design capture saved in the project (.luci/design/), as `luci serve` lists it. */
export interface SavedCapture {
  file: string;
  name: string;
  scope: string;
  type: string;
  source: string;
}

export type ItemChange =
  | { action: 'edit'; comment?: string; intent?: FeedbackIntent; priority?: FeedbackPriority }
  /** The person marks it done (after checking the agent's work). */
  | { action: 'done' }
  | { action: 'reopen' };

export interface PromptRequest {
  detail?: DetailLevel;
  /** Include items already sent (FR29: by default a copy holds only new items). */
  includeSent?: boolean;
}

export interface UpdateStatusSnapshot {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  dismissed: boolean;
  checkedAt: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
  preferences: { check: boolean; auto: boolean; dismissedVersion: string | null };
  install: { kind: 'npm' | 'pnpm' | 'local-dev'; canSelfUpdate: boolean; command: string };
  offlineOrSkipped?: boolean;
}

export interface UpgradeApplyResult {
  ok: boolean;
  command: string;
  updatedTo?: string | null;
  message: string;
  error?: string;
}

export type PushBackInput = Parameters<typeof pushBackNote>[0];

export interface FeedbackBackend {
  /** "project": saved in .luci/ through luci serve, where the agent sees it; "browser": this browser only. */
  readonly kind: 'project' | 'browser';
  list(): Promise<FeedbackItem[]>;
  add(item: NewItem): Promise<FeedbackItem>;
  change(ref: string, change: ItemChange): Promise<FeedbackItem>;
  remove(ref: string): Promise<void>;
  /** The prompt for the items to send, which are then marked sent. */
  prompt(request: PromptRequest): Promise<{ prompt: string | null; refs: string[] }>;
  clear(which: 'done' | 'all'): Promise<string[]>;
  /** Save a capture file into .luci/design/ (project only). */
  saveCapture?(fileName: string, markdown: string): Promise<{ path: string; replaced: boolean }>;
  /** Remove a saved capture file and its rules-meta entry (project only). */
  deleteCapture?(fileName: string): Promise<{ removed: boolean; file: string; undo?: RuleUndoData }>;
  /** Restore a removed capture file, rules-meta entry, and Figma layer bindings (project only). */
  restoreCapture?(undo: RuleUndoData): Promise<{ restored: boolean; rulesMeta: Record<string, RuleMeta>; state: SpecTaskState; report: string }>;
  /** The captures saved in .luci/design/ (project only). */
  listCaptures?(): Promise<SavedCapture[]>;
  /** One saved capture's text (project only). */
  readCapture?(file: string): Promise<string>;
  /** Propose a rule from a saved component capture (project only): the proposal's path and the rule's line. */
  proposeRule?(file: string): Promise<{ path: string; existed: boolean; rule: string }>;
  /** Map server-side positions (server components) to the project's files (project only). */
  resolveFrames?: ServerResolver;
  /** The project's own tokens, read from its stylesheets (project only; v0.4, remap to my tokens). */
  projectTokens?(): Promise<{ token: string; value: string }[]>;
  /** Keep a design check's latest run for the agent (v0.4, automatic design check) and reconcile open feedback notes. */
  saveCheck?(run: CheckRun): Promise<{ saved: boolean; resolved?: string[]; updated?: string[] }>;
  /** On spec (v0.7): read current task verdicts, rule provenance, Spec report, and settings. */
  getSpec?(): Promise<SpecSnapshot>;
  /** On spec (v0.7): persist verdicts for checked/changed components; with none, only when the check started. */
  saveSpecVerdicts?(input: { components: SpecComponent[]; widths?: number[]; replace?: boolean; keep?: string[]; page?: string; lastCheckedAt?: string }): Promise<SpecSnapshot>;
  /** On spec (v0.7): excuse drift on a component with a required reason. */
  excuseSpec?(input: { componentId: string; reason: string; role?: ReviewerRole; property?: string }): Promise<SpecSnapshot & { meta: RuleMeta | null; challenge: RuleChallengeStatus }>;
  /** On spec (v0.7): overwrite a saved rule file from the current build. */
  updateSpecRule?(input: { componentId?: string; ruleFile: string; markdown: string; role?: ReviewerRole; note?: string }): Promise<SpecSnapshot & { saved: { path: string; replaced: boolean }; meta: RuleMeta }>;
  /** On spec (v0.7): mark a challenged rule as reviewed without editing the rule file. */
  markRuleReviewed?(input: { ruleFile: string; role?: ReviewerRole; note?: string }): Promise<{ meta: RuleMeta; challenge: RuleChallengeStatus; rulesMeta: Record<string, RuleMeta>; report: string }>;
  /** On spec (v0.7): reset fix rounds and send drift back to the agent with an optional note. */
  sendBackSpec?(input: { componentId: string; note?: string; role?: ReviewerRole }): Promise<SpecSnapshot & { feedbackRef: string | null }>;
  /** User-local role from ~/.luci/profile.json (roles only, never personal names). */
  getUserProfile?(): Promise<{ role: ReviewerRole; saved: boolean }>;
  /** Save user-local role to ~/.luci/profile.json. */
  setUserRole?(role: ReviewerRole): Promise<{ role: ReviewerRole; saved: boolean }>;
  /** Read On spec settings from .luci/brain.json. */
  getSpecSettings?(): Promise<Required<OnSpecConfig> & { hooks?: string[] }>;
  /** Update On spec settings in .luci/brain.json. */
  setSpecSettings?(patch: Partial<OnSpecConfig>): Promise<Required<OnSpecConfig> & { hooks?: string[] }>;
  /** Read cached/fresh Luci CLI update status and preferences (~/.luci/). */
  getUpdates?(): Promise<UpdateStatusSnapshot>;
  /** Force a fresh check for a newer Luci CLI release. */
  checkUpdates?(): Promise<UpdateStatusSnapshot>;
  /** Update check/auto-update/dismiss preferences in ~/.luci/profile.json. */
  setUpdateSettings?(patch: Partial<{ check: boolean; auto: boolean; dismissedVersion: string | null }>): Promise<UpdateStatusSnapshot>;
  /** Says how to update from the terminal: `luci serve` runs no upgrade. */
  applyUpdate?(): Promise<UpgradeApplyResult>;
  /** Figma import review (v0.8): current status, questions, pending diff & local overrides. */
  getFigma?(): Promise<FigmaBridgeSnapshot>;
  /** Figma import questions waiting for a human answer. */
  getFigmaQuestions?(): Promise<FigmaQuestionsFile>;
  /** Answer one Figma question as a human reviewer. */
  answerFigmaQuestion?(input: { questionId: string; optionId: string; customValue?: string; selector?: string; component?: string; file?: string; role?: ReviewerRole }): Promise<{ remaining: number; question: FigmaQuestion; questions: FigmaQuestion[]; status: FigmaStatusInfo; layerSizes?: Record<string, FigmaLayerSizeHint>; rulesMeta: Record<string, RuleMeta>; report: string }>;
  /** Read pending Figma re-import diff. */
  getFigmaDiff?(): Promise<{ pendingDiff: FigmaPendingDiff | null }>;
  /** Accept, reject (creates labelled local override), or resolve a pending Figma diff item or group. */
  decideFigmaDiff?(input: { itemId?: string; group?: FigmaDiffGroup; action: FigmaDiffAction; rematchTargetKey?: string; confirmSwap?: boolean; reason?: string; role?: ReviewerRole }): Promise<{ remaining: number; pending: FigmaPendingDiff | null; status: FigmaStatusInfo; layerSizes?: Record<string, FigmaLayerSizeHint>; rulesMeta: Record<string, RuleMeta>; report: string }>;
  /** Record a labelled local override directly on a Figma-sourced rule. */
  overrideFigmaRule?(input: { ruleFile: string; part: string; property: string; localValue: string; reason: string; role?: ReviewerRole }): Promise<{ override: FigmaLayerOverride; status: FigmaStatusInfo; rulesMeta: Record<string, RuleMeta>; report: string }>;
  /** Change the code component or selector matched to a Figma layer rule. */
  changeFigmaMatch?(input: { layerKey: string; component?: string; file?: string; selector?: string; role?: ReviewerRole }): Promise<{ layer: FigmaLayerEntry; status: FigmaStatusInfo; rulesMeta: Record<string, RuleMeta>; report: string }>;
  getBlinkContext?(): Promise<BlinkContextGetResponse>;
  getBlinkRecords?(): Promise<BlinkRecordsResponse>;
  postBlinkContext?(input: BlinkContextPostRequest): Promise<BlinkContextPostResponse>;
  postBlinkSummary?(summary: BlinkSummary): Promise<{ ok: boolean }>;
  /** Push one side effect back as a note; the same change again returns the note that is open. */
  pushBack?(input: PushBackInput): Promise<FeedbackItem>;
}

export class BridgeError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'BridgeError';
    if (code) this.code = code;
  }
}

/** The project, through `luci serve` at `url` ("http://127.0.0.1:4545"). */
export function bridgeBackend(
  url: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  figmaToken?: string
): FeedbackBackend {
  // The key stays in here: nothing below hands it out
  const writes = keyedWrites(url, fetchImpl);
  writes.prepare();
  const call = async <T>(method: string, path: string, body?: unknown, options: { figma?: boolean } = {}): Promise<T> => {
    const request = (access: BridgeAccess) => {
      const figma = options.figma ? access.figmaToken ?? figmaToken : undefined;
      return fetchImpl(`${url}${path}`, {
        method,
        headers: {
          'x-luci': '1',
          ...(access.key ? { 'x-luci-key': access.key } : {}),
          ...(figma ? { 'x-luci-figma-token': figma } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    };
    let res: Response;
    try {
      res = await (method === 'GET' ? request({}) : writes.send(request));
    } catch {
      throw new BridgeError(`Luci is not reachable at ${url}. Is \`luci serve\` still running?`);
    }
    const data = await res.json().catch(() => ({})) as { error?: string; code?: string };
    if (!res.ok) throw new BridgeError(data.error ?? `Luci answered ${res.status}.`, data.code);
    return data as T;
  };
  return {
    kind: 'project',
    list: async () => (await call<{ items: FeedbackItem[] }>('GET', '/feedback')).items,
    add: async (item) => (await call<{ item: FeedbackItem }>('POST', '/feedback', item)).item,
    change: async (ref, change) => (await call<{ item: FeedbackItem }>('PATCH', `/feedback/${ref}`, change)).item,
    remove: async (ref) => { await call('DELETE', `/feedback/${ref}`); },
    prompt: (request) => call('POST', '/feedback/prompt', request),
    clear: async (which) => (await call<{ removed: string[] }>('POST', '/feedback/clear', { which })).removed,
    saveCapture: (fileName, markdown) => call('POST', '/design', { fileName, markdown }),
    deleteCapture: (fileName) => call('DELETE', `/design/${encodeURIComponent(fileName)}`),
    restoreCapture: (undo) => call('POST', '/design/restore', undo),
    listCaptures: async () => (await call<{ files: SavedCapture[] }>('GET', '/design')).files,
    proposeRule: (file) => call('POST', '/rule', { file }),
    readCapture: async (file) => (await call<{ markdown: string }>('GET', `/design/${encodeURIComponent(file)}`)).markdown,
    resolveFrames: async (frames) => (await call<{ locations: (SourceLocation | null)[] }>('POST', '/resolve', { frames })).locations,
    projectTokens: async () => (await call<{ tokens: { token: string; value: string }[] }>('GET', '/tokens')).tokens,
    saveCheck: (run) => call<{ saved: boolean; resolved: string[]; updated: string[] }>('POST', '/checks', run),
    getSpec: () => call<SpecSnapshot>('GET', '/spec'),
    saveSpecVerdicts: (input) => call<SpecSnapshot>('POST', '/spec/verdicts', input),
    excuseSpec: (input) => call<SpecSnapshot & { meta: RuleMeta | null; challenge: RuleChallengeStatus }>('POST', '/spec/excuse', input),
    updateSpecRule: (input) => call<SpecSnapshot & { saved: { path: string; replaced: boolean }; meta: RuleMeta }>('POST', '/spec/update-rule', input),
    markRuleReviewed: (input) => call<{ meta: RuleMeta; challenge: RuleChallengeStatus; rulesMeta: Record<string, RuleMeta>; report: string }>('POST', '/spec/reviewed', input),
    sendBackSpec: (input) => call<SpecSnapshot & { feedbackRef: string | null }>('POST', '/spec/send-back', input),
    getUserProfile: () => call<{ role: ReviewerRole; saved: boolean }>('GET', '/profile'),
    setUserRole: (role) => call<{ role: ReviewerRole; saved: boolean }>('PUT', '/profile', { role }),
    getSpecSettings: () => call<Required<OnSpecConfig> & { hooks?: string[]; hookFiles?: string[]; hookErrors?: string[] }>('GET', '/spec/settings'),
    setSpecSettings: (patch) => call<Required<OnSpecConfig> & { hooks?: string[]; hookFiles?: string[]; hookErrors?: string[] }>('PATCH', '/spec/settings', patch),
    getUpdates: () => call<UpdateStatusSnapshot>('GET', '/updates'),
    checkUpdates: () => call<UpdateStatusSnapshot>('POST', '/updates/check', {}),
    setUpdateSettings: (patch) => call<UpdateStatusSnapshot>('PATCH', '/updates/settings', patch),
    applyUpdate: () => call<UpgradeApplyResult>('POST', '/updates/apply', {}),
    getFigma: () => call<FigmaBridgeSnapshot>('GET', '/figma'),
    getFigmaQuestions: () => call<FigmaQuestionsFile>('GET', '/figma/questions'),
    answerFigmaQuestion: (input) => call('POST', '/figma/answer', input, { figma: true }),
    getFigmaDiff: () => call<{ pendingDiff: FigmaPendingDiff | null }>('GET', '/figma/diff'),
    decideFigmaDiff: (input) => call('POST', '/figma/decide', input, { figma: true }),
    overrideFigmaRule: (input) => call('POST', '/figma/override', input, { figma: true }),
    changeFigmaMatch: (input) => call('POST', '/figma/change-match', input, { figma: true }),
    getBlinkContext: () => call('GET', '/blink/context'),
    getBlinkRecords: () => call('GET', '/blink/records'),
    postBlinkContext: (input) => call('POST', '/blink/context', input),
    postBlinkSummary: (summary) => call('POST', '/blink/summary', summary),
    pushBack: async (input) => (await call<{ item: FeedbackItem }>('POST', '/blink/pushback', input)).item
  };
}

export interface BridgeHealth {
  ok: boolean;
  initialized: boolean;
  project?: string;
  /** Latest known project change time (from git HEAD or cheap shallow scan), read-only. */
  lastModifiedAt?: string;
  /** Why it is not reachable: refused, timed out, or an unexpected answer. */
  reason?: string;
  /** `luci serve` runs, but the person hasn't allowed this app's address (reason: its sentence with the command). */
  unknownAddress?: true;
}

/** Is `luci serve` answering at this address? One try, at most `timeoutMs`. */
export async function bridgeHealth(url: string, timeoutMs = 3000): Promise<BridgeHealth> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/health`, { signal: ctrl.signal, cache: 'no-store' });
    const data = await res.json() as { ok?: boolean; initialized?: boolean; project?: string; lastModifiedAt?: string; error?: string };
    // An app address the project doesn't know yet: asking for the key makes `luci serve` ask the person about it
    if (res.status === 403) askForKey(url, fetch).catch(() => undefined);
    if (!res.ok || !data.ok) {
      // Its refusals have no code (that answer holds nothing but this sentence); only this one names the command
      const unknownAddress = res.status === 403 && /`luci toolbar allow http/.test(data.error ?? '');
      return { ok: false, initialized: false, reason: data.error ?? `answered ${res.status}`, ...(unknownAddress ? { unknownAddress } : {}) };
    }
    return {
      ok: true,
      initialized: Boolean(data.initialized),
      ...(data.project ? { project: data.project } : {}),
      ...(data.lastModifiedAt ? { lastModifiedAt: data.lastModifiedAt } : {})
    };
  } catch (err) {
    return { ok: false, initialized: false, reason: ctrl.signal.aborted ? `no answer within ${timeoutMs}ms` : err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is `luci serve` answering? One try by default (a refused connection takes about 2s on Windows, so
 * retries would hold the toolbar back); the toolbar's "This browser" badge checks again on a click.
 */
export async function bridgeReachable(url: string, options: { attempts?: number; timeoutMs?: number; waitMs?: number } = {}): Promise<BridgeHealth> {
  const attempts = options.attempts ?? 1;
  let last: BridgeHealth = { ok: false, initialized: false };
  for (let i = 0; i < attempts; i++) {
    last = await bridgeHealth(url, options.timeoutMs ?? 3000);
    if (last.ok) return last;
    if (i < attempts - 1) await new Promise(r => setTimeout(r, options.waitMs ?? 300));
  }
  return last;
}

/** A tiny storage interface (localStorage fits), so tests can use a Map. */
export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');

/** This browser only: items under one storage key for the app's address. */
export function browserBackend(storage: KeyValue, key = 'luci.feedback'): FeedbackBackend {
  const load = (): FeedbackItem[] => {
    try {
      const raw = JSON.parse(storage.getItem(key) ?? '[]') as unknown[];
      return byRef(raw.flatMap(r => { const p = feedbackItemSchema.safeParse(r); return p.success ? [p.data] : []; }));
    } catch {
      return [];
    }
  };
  const save = (items: FeedbackItem[]) => storage.setItem(key, JSON.stringify(items));
  const now = () => new Date().toISOString();
  const update = (ref: string, fn: (i: FeedbackItem) => FeedbackItem) => {
    const items = load();
    const i = items.findIndex(x => x.ref === ref);
    if (i === -1) throw new BridgeError(`No feedback item ${ref}.`);
    items[i] = feedbackItemSchema.parse({ ...fn(items[i]!), updatedAt: now() });
    save(items);
    return items[i]!;
  };
  return {
    kind: 'browser',
    list: async () => load(),
    add: async (input) => {
      const items = load();
      const route = input.page.route ?? routeOf(input.page.url);
      const at = now();
      const item = feedbackItemSchema.parse({
        id: randomId(), ref: nextRef(items, route), page: { ...input.page, route }, target: input.target,
        comment: input.comment, ...(input.layout ? { layout: input.layout } : {}), ...(input.wireframe ? { wireframe: input.wireframe } : {}), ...(input.check ? { check: input.check } : {}), ...(input.reviewerRoles?.length ? { reviewerRoles: input.reviewerRoles } : {}), intent: input.intent, priority: input.priority, status: 'pending', createdAt: at, updatedAt: at, thread: []
      });
      save([...items, item]);
      return item;
    },
    change: async (ref, change) => update(ref, i => {
      if (change.action === 'done') return { ...i, status: 'resolved' };
      if (change.action === 'reopen') { const { resolution: _r, ...rest } = i; return { ...rest, status: 'pending' }; }
      return { ...i, ...(change.comment ? { comment: change.comment } : {}), ...(change.intent ? { intent: change.intent } : {}), ...(change.priority ? { priority: change.priority } : {}) };
    }),
    remove: async (ref) => save(load().filter(i => i.ref !== ref)),
    prompt: async (request) => {
      const items = load();
      const send = items.filter(i => (request.includeSent ? OPEN_STATUSES.includes(i.status) : i.status === 'pending'));
      if (!send.length) return { prompt: null, refs: [] };
      const prompt = formatFeedbackPrompt(send, { detail: request.detail ?? 'standard' });
      const at = now();
      const refs = new Set(send.map(i => i.ref));
      save(items.map(i => (refs.has(i.ref) ? { ...i, status: i.status === 'pending' ? 'sent' : i.status, sentAt: at, updatedAt: at } : i)));
      return { prompt, refs: [...refs] };
    },
    clear: async (which) => {
      const items = load();
      const gone = items.filter(i => which === 'all' || i.status === 'resolved' || i.status === 'dismissed');
      save(items.filter(i => !gone.includes(i)));
      return gone.map(i => i.ref);
    },
    saveCheck: async (run: CheckRun) => {
      const items = load();
      const normalize = (f: string) => f.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
      const runDesign = normalize(run.design);
      const runRoute = routeOf(run.page);
      const diffKey = (part: string, property: string, state?: string) => `${part}::${property}::${state ?? ''}`;
      const diffMap = new Map(run.differences.map(d => [diffKey(d.part, d.property, d.state), d]));
      const resolved: string[] = [];
      const updated: string[] = [];
      let changed = false;

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx]!;
        if (!OPEN_STATUSES.includes(item.status) || !item.check) continue;
        if (normalize(item.check.design) !== runDesign) continue;
        if (item.target.selector !== run.selector) continue;
        const itemRoute = item.page.route ?? routeOf(item.page.url);
        if (itemRoute !== runRoute) continue;

        const key = diffKey(item.check.part, item.check.property, item.check.state);
        const remaining = diffMap.get(key);
        if (!remaining) {
          items[idx] = { ...item, status: 'resolved', resolution: `Resolved automatically: matches design on check at ${run.checkedAt}`, updatedAt: now() };
          resolved.push(item.ref);
          changed = true;
        } else if (remaining.actual !== item.check.actual) {
          items[idx] = { ...item, comment: remaining.comment, check: { ...item.check, actual: remaining.actual }, updatedAt: now() };
          updated.push(item.ref);
          changed = true;
        }
      }
      if (changed) save(items);
      return { saved: true, resolved, updated };
    }
  };
}
