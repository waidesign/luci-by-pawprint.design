/**
 * On spec store (v0.7):
 * - .luci/local/on-spec.json   (git-ignored per-task verdicts, 2-round counters, needsHuman)
 * - .luci/local/spec-report.md (git-ignored markdown Spec report, kept in sync on every write)
 * - .luci/design/rules-meta.json (committed rule provenance, confirming role, history & challenges)
 *
 * Roles only (REVIEWER_ROLES) are written; never personal names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_FILES, PRODUCT } from '@luci-dev/format';
import {
  DEFAULT_SPEC_WIDTHS,
  formatDriftDetail,
  formatSpecReport,
  getRuleChallengeStatus,
  ruleMetaSchema,
  rulesMetaFileSchema,
  specComponentSchema,
  specExcuseSchema,
  specTaskStateSchema,
  type RuleChallengeStatus,
  type RuleMeta,
  type RuleOrigin,
  type RulesMetaFile,
  type SpecComponent,
  type SpecTaskState
} from '@luci-dev/format/capture';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import { ensureLocalDir, memoryDir } from '../layout/brainLayout.js';
import { readActiveTask } from '../memory/activeTask.js';
import { FeedbackStore, writeAtomic } from '../feedback/feedbackStore.js';
import { DesignStore } from './designStore.js';

export const ON_SPEC_FILE = 'on-spec.json';
export const SPEC_REPORT_FILE = 'spec-report.md';
export const RULES_META_FILE = 'rules-meta.json';

export class SpecError extends Error {}

const nowIso = () => new Date().toISOString();

const slug = (text: string | null) =>
  String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'default';

export function normalizeRuleKey(ruleFile: string): string {
  return ruleFile.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
}

/** Stable task key derived from active-task.md so fix-round counters reset between tasks. */
export function activeTaskKey(projectDir: string): string {
  const task = readActiveTask(projectDir);
  if (!task || task.status !== 'active') return 'default';
  const prefix = task.started ?? 'active';
  return `${prefix}-${slug(task.task)}`;
}

function isoFromDate(dateStr: string | undefined): string {
  if (!dateStr) return nowIso();
  if (/^\d{4}-\d{2}-\d{2}T/.test(dateStr)) return dateStr;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return `${dateStr}T00:00:00.000Z`;
  return nowIso();
}

export class SpecStore {
  readonly stateFile: string;
  readonly reportFile: string;
  readonly metaFile: string;

  constructor(readonly projectDir: string) {
    const dir = memoryDir(projectDir);
    this.stateFile = path.join(dir, MEMORY_FILES.local, ON_SPEC_FILE);
    this.reportFile = path.join(dir, MEMORY_FILES.local, SPEC_REPORT_FILE);
    this.metaFile = path.join(dir, MEMORY_FILES.design, RULES_META_FILE);
  }

  get available(): boolean {
    return fs.existsSync(memoryDir(this.projectDir));
  }

  private emptyState(taskKey?: string, widths: number[] = [...DEFAULT_SPEC_WIDTHS]): SpecTaskState {
    return {
      version: 1,
      taskKey: taskKey ?? activeTaskKey(this.projectDir),
      updatedAt: nowIso(),
      widths,
      components: []
    };
  }

  /** Read the current task's verdicts. Returns an empty state if absent or from an older task. */
  readState(): SpecTaskState {
    const expectedKey = activeTaskKey(this.projectDir);
    try {
      const parsed = specTaskStateSchema.safeParse(JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
      if (!parsed.success) return this.emptyState(expectedKey);
      if (parsed.data.taskKey !== expectedKey) return this.emptyState(expectedKey, parsed.data.widths);
      return parsed.data;
    } catch {
      return this.emptyState(expectedKey);
    }
  }

  /** Write state atomically and keep .luci/local/spec-report.md in sync. */
  writeState(state: SpecTaskState): SpecTaskState {
    if (!this.available) {
      throw new SpecError(`No ${PRODUCT.projectDir}/ in ${this.projectDir}. Run \`${PRODUCT.command} init\` there first.`);
    }
    const valid = specTaskStateSchema.parse(state);
    ensureLocalDir(this.projectDir);
    writeAtomic(this.stateFile, `${JSON.stringify(valid, null, 2)}\n`);
    writeAtomic(this.reportFile, formatSpecReport(valid, this.listRulesMeta()));
    return valid;
  }

  /** Clear task-scoped verdicts and round counters (called when a task finishes or changes). */
  resetTaskState(newTaskKey?: string): void {
    if (!this.available) return;
    if (!fs.existsSync(this.stateFile) && !fs.existsSync(this.reportFile)) return;
    this.writeState(this.emptyState(newTaskKey));
  }

  /**
   * Merge newly checked component verdicts into the current task state.
   * Preserves fixRounds, needsHuman, lastBlockedAt, and active Excuses across re-checks;
   * clears fixRounds/needsHuman/excuse automatically once a component returns to on-spec.
   * `lastCheckedAt` is when the finished check started; with no components it is all that is saved.
   * Several tabs save here: a component's older result never replaces a newer one, and with `page`
   * (a pathname) `replace` removes only that screen's components, none of them newer than the check
   * and none in `keep`, which another open tab still shows.
   */
  saveVerdicts(input: {
    components: SpecComponent[];
    widths?: number[];
    replace?: boolean;
    keep?: string[];
    page?: string;
    lastCheckedAt?: string;
    at?: string;
  }): SpecTaskState {
    const current = this.readState();
    const now = Date.now();
    // Two tabs can finish out of order: keep the check that started last. A saved time in the future is none
    const savedCheckedAt = current.lastCheckedAt && Date.parse(current.lastCheckedAt) <= now ? current.lastCheckedAt : undefined;
    const lastCheckedAt = [savedCheckedAt, input.lastCheckedAt]
      .filter((t): t is string => t !== undefined)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .pop();
    if (input.lastCheckedAt && input.components.length === 0 && !input.replace) {
      return this.writeState({ ...current, lastCheckedAt });
    }
    const byId = new Map(current.components.map(c => [c.id, c]));
    const updatedAt = input.at ?? nowIso();
    // A time in the future (the clock was set back) is not newer: nothing could replace it
    const isNewer = (saved: string, incoming: string) => Date.parse(saved) > Date.parse(incoming) && Date.parse(saved) <= now;

    const mergeOne = (incomingRaw: SpecComponent): SpecComponent => {
      const incoming = specComponentSchema.parse(incomingRaw);
      const prev = byId.get(incoming.id);
      if (!prev) return incoming;
      if (isNewer(prev.checkedAt, incoming.checkedAt)) return prev;
      if (incoming.state === 'on-spec') {
        return {
          ...incoming,
          fixRounds: 0,
          needsHuman: false,
          lastBlockedAt: null,
          excuse: null
        };
      }
      if (incoming.state === 'drift' && prev.state === 'excused' && prev.excuse) {
        return {
          ...incoming,
          state: 'excused',
          excuse: prev.excuse,
          fixRounds: prev.fixRounds,
          needsHuman: false,
          lastBlockedAt: prev.lastBlockedAt ?? null
        };
      }
      if (incoming.state === 'drift') {
        return {
          ...incoming,
          // Only the gate and Send back change these; a page may still hold older ones
          fixRounds: prev.fixRounds,
          needsHuman: prev.needsHuman,
          lastBlockedAt: prev.lastBlockedAt ?? null,
          excuse: null
        };
      }
      return incoming;
    };

    let nextComponents: SpecComponent[];
    if (input.replace) {
      const sent = new Set(input.components.map(c => c.id));
      const { page, lastCheckedAt: checkedAt } = input;
      const kept = page === undefined ? [] : current.components.filter(c =>
        !sent.has(c.id)
        && (!c.id.endsWith(`::${page}`) || input.keep?.includes(c.id) || (checkedAt !== undefined && Date.parse(checkedAt) > 0 && isNewer(c.checkedAt, checkedAt)))
      );
      nextComponents = [...kept, ...input.components.map(mergeOne)];
    } else {
      const map = new Map(current.components.map(c => [c.id, c]));
      for (const comp of input.components) {
        const merged = mergeOne(comp);
        map.set(merged.id, merged);
      }
      nextComponents = [...map.values()];
    }

    return this.writeState({
      version: 1,
      taskKey: current.taskKey,
      updatedAt,
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      widths: input.widths && input.widths.length > 0 ? input.widths : current.widths,
      components: nextComponents
    });
  }

  /** Read persisted .luci/design/rules-meta.json (without backfills). */
  readRulesMetaFile(): RulesMetaFile {
    try {
      const parsed = rulesMetaFileSchema.safeParse(JSON.parse(fs.readFileSync(this.metaFile, 'utf8')));
      return parsed.success ? parsed.data : { version: 1, rules: {} };
    } catch {
      return { version: 1, rules: {} };
    }
  }

  private writeRulesMetaFile(data: RulesMetaFile): void {
    if (!this.available) {
      throw new SpecError(`No ${PRODUCT.projectDir}/ in ${this.projectDir}. Run \`${PRODUCT.command} init\` there first.`);
    }
    const valid = rulesMetaFileSchema.parse(data);
    fs.mkdirSync(path.dirname(this.metaFile), { recursive: true });
    writeAtomic(this.metaFile, `${JSON.stringify(valid, null, 2)}\n`);
  }

  private backfillMeta(ruleKey: string): RuleMeta | null {
    const file = new DesignStore(this.projectDir).list().find(d => d.file === ruleKey);
    if (!file) return null;
    return {
      origin: 'capture',
      originDetail: file.source || undefined,
      confirmedByRole: 'Designer',
      confirmedAt: isoFromDate(file.captured),
      history: []
    };
  }

  /** Read rule provenance for one rule file, backfilling from .design.md frontmatter when needed. */
  getRuleMeta(ruleFile: string): RuleMeta | null {
    const key = normalizeRuleKey(ruleFile);
    const stored = this.readRulesMetaFile().rules[key];
    if (stored) return stored;
    return this.backfillMeta(key);
  }

  /** Combined map of stored rules-meta entries plus read-only backfills for every .design.md file. */
  listRulesMeta(): Record<string, RuleMeta> {
    const stored = this.readRulesMetaFile().rules;
    const out: Record<string, RuleMeta> = {};
    for (const df of new DesignStore(this.projectDir).list()) {
      out[df.file] = stored[df.file] ?? {
        origin: 'capture',
        originDetail: df.source || undefined,
        confirmedByRole: 'Designer',
        confirmedAt: isoFromDate(df.captured),
        history: []
      };
    }
    for (const [k, v] of Object.entries(stored)) {
      if (!(k in out)) out[k] = v;
    }
    return out;
  }

  /** Mutate an in-memory rules-meta map cleanly and validate without writing to disk. */
  prepareRuleCreated(
    fileData: RulesMetaFile,
    ruleFile: string,
    input: { origin: RuleOrigin; originDetail?: string; role: ReviewerRole; note?: string; at?: string; contentChanged?: boolean }
  ): RuleMeta {
    const key = normalizeRuleKey(ruleFile);
    const at = input.at ?? nowIso();
    const existing = fileData.rules[key];
    if (existing && input.contentChanged === false) {
      return existing;
    }
    const meta: RuleMeta = ruleMetaSchema.parse({
      origin: input.origin,
      originDetail: input.originDetail ?? existing?.originDetail,
      confirmedByRole: input.role,
      confirmedAt: at,
      history: [
        ...(existing?.history ?? []),
        {
          kind: existing ? 'updated' : 'created',
          origin: input.origin,
          role: input.role,
          at,
          note: input.note ?? (existing ? 'Rule replaced' : 'Rule saved')
        }
      ]
    });
    fileData.rules[key] = meta;
    return meta;
  }

  /** Record rule provenance when a new rule is created or imported. */
  recordRuleCreated(
    ruleFile: string,
    input: { origin: RuleOrigin; originDetail?: string; role: ReviewerRole; note?: string; at?: string; contentChanged?: boolean }
  ): RuleMeta {
    const fileData = this.readRulesMetaFile();
    const meta = this.prepareRuleCreated(fileData, ruleFile, input);
    this.writeRulesMetaFile(fileData);
    return meta;
  }

  /** Record a labelled local override on an imported Figma rule (Brief 02 §5 / On spec req. 24). */
  recordFigmaOverride(
    ruleFile: string,
    input: { part: string; property: string; reason: string; role: ReviewerRole; note?: string; at?: string }
  ): RuleMeta {
    if (!REVIEWER_ROLES.includes(input.role)) {
      throw new SpecError(`Unknown role: ${input.role}`);
    }
    const reason = input.reason.trim();
    if (!reason) throw new SpecError('A reason is required for a Figma local override.');
    const key = normalizeRuleKey(ruleFile);
    const at = input.at ?? nowIso();
    const fileData = this.readRulesMetaFile();
    const base = fileData.rules[key] ?? this.backfillMeta(key) ?? {
      origin: 'figma' as const,
      confirmedByRole: input.role,
      confirmedAt: at,
      history: []
    };
    const meta = ruleMetaSchema.parse({
      ...base,
      origin: 'figma',
      confirmedByRole: input.role,
      confirmedAt: at,
      history: [
        ...base.history,
        {
          kind: 'figma-override',
          origin: 'figma',
          role: input.role,
          at,
          reason,
          component: key,
          property: `${input.part} ${input.property}`,
          ...(input.note ? { note: input.note } : {})
        }
      ]
    });
    fileData.rules[key] = meta;
    this.writeRulesMetaFile(fileData);
    if (fs.existsSync(this.stateFile)) {
      writeAtomic(this.reportFile, formatSpecReport(this.readState(), this.listRulesMeta()));
    }
    return meta;
  }

  /** Excuse drift on a component with a required non-empty reason (Brief 01 req. 4, 15, 22, 23). */
  excuse(input: {
    componentId: string;
    reason: string;
    role: ReviewerRole;
    property?: string;
    at?: string;
  }): { state: SpecTaskState; meta: RuleMeta | null; challenge: RuleChallengeStatus } {
    if (!REVIEWER_ROLES.includes(input.role)) {
      throw new SpecError(`Unknown role: ${input.role}`);
    }
    const at = input.at ?? nowIso();
    const parsedExcuse = specExcuseSchema.safeParse({
      reason: input.reason,
      role: input.role,
      at,
      property: input.property
    });
    if (!parsedExcuse.success) {
      throw new SpecError('A reason is required to excuse drift.');
    }

    const state = this.readState();
    const idx = state.components.findIndex(c => c.id === input.componentId);
    if (idx < 0) throw new SpecError(`Component not found in On spec state: ${input.componentId}`);
    const comp = state.components[idx]!;
    state.components[idx] = {
      ...comp,
      state: 'excused',
      needsHuman: false,
      excuse: parsedExcuse.data
    };
    state.updatedAt = at;

    let meta: RuleMeta | null = null;
    if (comp.ruleFile) {
      const key = normalizeRuleKey(comp.ruleFile);
      const fileData = this.readRulesMetaFile();
      const base = fileData.rules[key] ?? this.backfillMeta(key) ?? {
        origin: 'capture' as const,
        confirmedByRole: input.role,
        confirmedAt: at,
        history: []
      };
      meta = ruleMetaSchema.parse({
        ...base,
        history: [
          ...base.history,
          {
            kind: 'excuse',
            role: input.role,
            at,
            reason: parsedExcuse.data.reason,
            component: comp.selector,
            property: input.property ?? comp.differences[0]?.property
          }
        ]
      });
      fileData.rules[key] = meta;
      this.writeRulesMetaFile(fileData);
    }

    const savedState = this.writeState(state);
    return {
      state: savedState,
      meta,
      challenge: getRuleChallengeStatus(meta)
    };
  }

  /**
   * Update a saved .design.md rule from the built component (Brief 01 req. 15, 22, 23).
   * Resets challenge count via an 'updated' history entry and moves matching components to on-spec.
   */
  updateRule(input: {
    componentId?: string;
    ruleFile: string;
    markdown: string;
    role: ReviewerRole;
    note?: string;
    at?: string;
  }): { saved: { path: string; replaced: boolean }; state: SpecTaskState; meta: RuleMeta } {
    if (!REVIEWER_ROLES.includes(input.role)) {
      throw new SpecError(`Unknown role: ${input.role}`);
    }
    const key = normalizeRuleKey(input.ruleFile);
    const at = input.at ?? nowIso();
    const designStore = new DesignStore(this.projectDir);
    const prevRaw = designStore.read(key);
    const nextNormalized = (input.markdown.endsWith('\n') ? input.markdown : `${input.markdown}\n`).replace(/\r\n/g, '\n');
    const contentChanged = prevRaw === null || prevRaw.replace(/\r\n/g, '\n') !== nextNormalized;
    const saved = designStore.save(key, input.markdown);

    const fileData = this.readRulesMetaFile();
    const base = fileData.rules[key] ?? this.backfillMeta(key);
    const meta = !contentChanged && base
      ? base
      : ruleMetaSchema.parse({
        origin: 'update-rule',
        originDetail: base?.originDetail ?? saved.path,
        confirmedByRole: input.role,
        confirmedAt: at,
        history: [
          ...(base?.history ?? []),
          {
            kind: 'updated',
            origin: 'update-rule',
            role: input.role,
            at,
            note: input.note ?? 'Updated rule from built component',
            component: input.componentId
          }
        ]
      });
    if (contentChanged || !fileData.rules[key]) {
      fileData.rules[key] = meta;
      this.writeRulesMetaFile(fileData);
    }

    const state = this.readState();
    let changed = false;
    for (let i = 0; i < state.components.length; i++) {
      const c = state.components[i]!;
      const sameRule = c.ruleFile !== null && normalizeRuleKey(c.ruleFile) === key;
      if ((input.componentId && c.id === input.componentId) || sameRule) {
        state.components[i] = {
          ...c,
          ruleFile: saved.path,
          state: 'on-spec',
          checkedAt: at,
          differences: [],
          fixRounds: 0,
          needsHuman: false,
          lastBlockedAt: null,
          excuse: null
        };
        changed = true;
      }
    }
    state.updatedAt = at;
    const savedState = changed || fs.existsSync(this.stateFile) ? this.writeState(state) : state;
    return { saved, state: savedState, meta };
  }

  /** Reset a rule's challenge banner without modifying the rule file ("Keep as is (reviewed)"). */
  markRuleReviewed(input: {
    ruleFile: string;
    role: ReviewerRole;
    note?: string;
    at?: string;
  }): { meta: RuleMeta; challenge: RuleChallengeStatus } {
    if (!REVIEWER_ROLES.includes(input.role)) {
      throw new SpecError(`Unknown role: ${input.role}`);
    }
    const key = normalizeRuleKey(input.ruleFile);
    const at = input.at ?? nowIso();
    const fileData = this.readRulesMetaFile();
    const base = fileData.rules[key] ?? this.backfillMeta(key);
    if (!base) throw new SpecError(`Rule not found: ${key}`);

    const meta = ruleMetaSchema.parse({
      ...base,
      history: [
        ...base.history,
        {
          kind: 'reviewed',
          role: input.role,
          at,
          note: input.note ?? 'Keep as is (reviewed)'
        }
      ]
    });
    fileData.rules[key] = meta;
    this.writeRulesMetaFile(fileData);
    if (fs.existsSync(this.stateFile)) {
      writeAtomic(this.reportFile, formatSpecReport(this.readState(), this.listRulesMeta()));
    }
    return { meta, challenge: getRuleChallengeStatus(meta) };
  }

  /**
   * Send a drifting component back to the agent with 2 fresh fix rounds and an optional note
   * queued as a pending Feedback item (Brief 01 req. 15).
   */
  sendBack(input: {
    componentId: string;
    note?: string;
    role?: ReviewerRole;
    at?: string;
  }): { state: SpecTaskState; feedbackRef: string | null } {
    const at = input.at ?? nowIso();
    const state = this.readState();
    const idx = state.components.findIndex(c => c.id === input.componentId);
    if (idx < 0) throw new SpecError(`Component not found in On spec state: ${input.componentId}`);
    const comp = state.components[idx]!;
    state.components[idx] = {
      ...comp,
      state: 'drift',
      fixRounds: 0,
      needsHuman: false,
      lastBlockedAt: null,
      excuse: null
    };
    state.updatedAt = at;
    const savedState = this.writeState(state);

    let feedbackRef: string | null = null;
    const fb = new FeedbackStore(this.projectDir);
    if (fb.available) {
      const diffLines = comp.differences.slice(0, 3).map(d => formatDriftDetail(d)).join('; ');
      const humanNote = input.note?.trim();
      const comment = humanNote
        ? `${humanNote}${diffLines ? ` (${diffLines})` : ''}`
        : `Fix On spec drift on ${comp.name}${diffLines ? `: ${diffLines}` : ''}`;
      let pageUrl = comp.page;
      if (!/^https?:\/\//.test(pageUrl)) {
        pageUrl = `http://127.0.0.1/${pageUrl.replace(/^\/+/, '')}`;
      }
      const firstDiff = comp.differences[0];
      const validStates = ['hover', 'focus', 'focus-visible', 'active', 'disabled'] as const;
      const diffState = validStates.find(s => s === firstDiff?.state);
      const item = fb.add({
        page: { url: pageUrl },
        target: {
          kind: 'element',
          selector: comp.selector,
          element: comp.name
        },
        comment,
        intent: 'fix',
        priority: firstDiff?.priority ?? 'medium',
        ...(comp.ruleFile && firstDiff ? {
          check: {
            design: comp.ruleFile,
            part: firstDiff.part,
            property: firstDiff.property,
            expected: firstDiff.expected,
            actual: firstDiff.actual,
            ...(diffState ? { state: diffState } : {})
          }
        } : {}),
        ...(input.role ? { reviewerRoles: [input.role] } : {})
      });
      feedbackRef = item.ref;
    }

    return { state: savedState, feedbackRef };
  }

  /** Remove one rule's history entry from `.luci/design/rules-meta.json`. */
  removeRuleMeta(ruleFile: string): boolean {
    const key = normalizeRuleKey(ruleFile);
    const fileData = this.readRulesMetaFile();
    if (!(key in fileData.rules)) return false;
    delete fileData.rules[key];
    this.writeRulesMetaFile(fileData);
    return true;
  }

  /** Delete a saved rule file, its `rules-meta.json` history entry, and either drop or mark `No rule` on matching verdicts. */
  removeRule(ruleFile: string, options: { keepAsNoRule?: boolean } = {}): {
    removedFile: boolean;
    removedMeta: boolean;
    previousMeta: RuleMeta | null;
    state: SpecTaskState;
    rulesMeta: Record<string, RuleMeta>;
    report: string;
  } {
    const key = normalizeRuleKey(ruleFile);
    const metaBefore = this.readRulesMetaFile().rules[key] ?? null;
    const removedFile = new DesignStore(this.projectDir).remove(key);
    const removedMeta = this.removeRuleMeta(key);

    const state = this.readState();
    let nextComponents = state.components;
    let changed = false;
    if (options.keepAsNoRule) {
      nextComponents = state.components.map(c => {
        const cf = c.ruleFile ? normalizeRuleKey(c.ruleFile) : null;
        const mf = c.matchedRuleFile ? normalizeRuleKey(c.matchedRuleFile) : null;
        if (cf !== key && mf !== key) return c;
        changed = true;
        return {
          ...c,
          ruleFile: null,
          state: 'no-rule' as const,
          matches: 0,
          differences: [],
          fixRounds: 0,
          needsHuman: false,
          reason: 'missing-rule' as const,
          matchedRuleFile: undefined,
          hadRule: true,
          note: undefined,
          excuse: null
        };
      });
    } else {
      nextComponents = state.components.filter(c => {
        const cf = c.ruleFile ? normalizeRuleKey(c.ruleFile) : null;
        const mf = c.matchedRuleFile ? normalizeRuleKey(c.matchedRuleFile) : null;
        return cf !== key && mf !== key;
      });
      changed = nextComponents.length !== state.components.length;
    }
    let savedState = state;
    if (changed || fs.existsSync(this.stateFile)) {
      savedState = this.writeState({ ...state, updatedAt: nowIso(), components: nextComponents });
    }
    const rulesMeta = this.listRulesMeta();
    return {
      removedFile,
      removedMeta,
      previousMeta: metaBefore ? structuredClone(metaBefore) : null,
      state: savedState,
      rulesMeta,
      report: formatSpecReport(savedState, rulesMeta)
    };
  }

  /** Restore a previously deleted rule file and its optional `rules-meta.json` history entry. */
  restoreRule(input: { fileName: string; markdown: string; meta?: RuleMeta | null }): {
    saved: { path: string; replaced: boolean };
    state: SpecTaskState;
    rulesMeta: Record<string, RuleMeta>;
    report: string;
  } {
    const key = normalizeRuleKey(input.fileName);
    const saved = new DesignStore(this.projectDir).save(key, input.markdown);
    if (input.meta) {
      const fileData = this.readRulesMetaFile();
      fileData.rules[key] = ruleMetaSchema.parse(input.meta);
      this.writeRulesMetaFile(fileData);
    }
    const state = this.readState();
    const rulesMeta = this.listRulesMeta();
    return {
      saved,
      state,
      rulesMeta,
      report: formatSpecReport(state, rulesMeta)
    };
  }

  /** Format the current Spec report markdown on demand. */
  formatReport(): string {
    return formatSpecReport(this.readState(), this.listRulesMeta());
  }
}
