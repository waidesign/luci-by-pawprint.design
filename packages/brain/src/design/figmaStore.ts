/**
 * Local storage and workflow engine for Figma import (v0.8, Brief 02).
 *
 * Files written inside `.luci/` (no layer text, no network calls):
 * - `.luci/figma/layers.json`               (committed ID -> code component bindings & overrides)
 * - `.luci/figma/tokens.json`               (committed variable ID -> CSS token bindings)
 * - `.luci/figma/imports/<file>-<frame>.json` (last accepted snapshot per frame)
 * - `.luci/local/figma-questions.json`      (git-ignored pending human questions)
 * - `.luci/local/figma-pending.json`        (git-ignored pending re-import diff)
 */
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_FILES, PRODUCT } from '@luci-dev/format';
import {
  CAPTURE_EXTENSION,
  formatCapture,
  mergeFigmaSystemCaptures,
  parseCapture,
  parseCollection,
  parseTokens,
  readComponentFile,
  rulesMetaFileSchema,
  toCaptureName,
  type ColorSystem,
  type SpacingSystem,
  type TypographySystem
} from '@luci-dev/format/capture';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import {
  computeFigmaReimportDiff,
  computeRemovedLayersFingerprint,
  computeStructureSignature,
  detectDuplicateFileOffer,
  FIGMA_ERROR_CODES,
  figmaCaptureFileName,
  formatFigmaDiffSummary,
  figmaImportSnapshotSchema,
  figmaLayersFileSchema,
  figmaPendingDiffSchema,
  figmaQuestionsFileSchema,
  figmaTokensFileSchema,
  formatVariableValue,
  layerIdentityKey,
  matchFigmaTokens,
  matchLayersFirstPass,
  normalizeFigmaPayload,
  normalizeFrameNodeId,
  proposeSameNameGroups,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  validateFigmaPayload,
  type CodeComponentCandidate,
  type FigmaDiffGroup,
  type FigmaDiffItem,
  type FigmaImportPayload,
  type FigmaImportSnapshot,
  type FigmaLayerEntry,
  type FigmaLayerOverride,
  type FigmaLayerSizeHint,
  type FigmaLayerStatus,
  type FigmaLayersFile,
  type FigmaMatchHow,
  type FigmaPendingDiff,
  type FigmaQuestion,
  type FigmaQuestionsFile,
  type FigmaTokensFile,
  type ProjectTokenCandidate
} from '@luci-dev/format/figma';
import { writeAtomic } from '../feedback/feedbackStore.js';
import { ensureLocalDir, memoryDir } from '../layout/brainLayout.js';
import { readUserRole } from '../memory/userProfile.js';
import { findStylesheets } from './baseline.js';
import { detectCodeComponentChanges, scanCodeComponents } from './codeComponents.js';
import { DESIGN_FILE_NAME, DesignStore, MAX_DESIGN_BYTES } from './designStore.js';
import { SpecStore } from './specStore.js';

export const FIGMA_DIR = 'figma';
export const FIGMA_IMPORTS_DIR = 'imports';
export const FIGMA_LAYERS_FILE = 'layers.json';
export const FIGMA_TOKENS_FILE = 'tokens.json';
export const FIGMA_QUESTIONS_FILE = 'figma-questions.json';
export const FIGMA_PENDING_FILE = 'figma-pending.json';

export class FigmaError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'FigmaError';
    if (code) this.code = code;
  }
}

export interface FigmaImportReport {
  ok: true;
  dryRun: boolean;
  isReimport: boolean;
  fileKey: string;
  frameNodeId: string;
  fileLabel: string;
  frameLabel: string;
  writtenFiles: string[];
  questionsCount: number;
  questions: FigmaQuestion[];
  matchedByName: { layerKey: string; label: string; component: string }[];
  matchedByCodeConnect: { layerKey: string; label: string; component: string }[];
  diffSummary: string;
  diffItems: FigmaDiffItem[];
  notes: string[];
}

export interface FigmaMatchedRuleSummary {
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

export interface FigmaStatusSummary {
  filesCount: number;
  framesCount: number;
  layersCount: number;
  tokensCount: number;
  questionsCount: number;
  pendingDiffCount: number;
  overridesCount: number;
  orphanedCount: number;
  waitingCount: number;
  matchedRules: FigmaMatchedRuleSummary[];
}

export class FigmaStore {
  readonly figmaDir: string;
  readonly importsDir: string;
  readonly layersFile: string;
  readonly tokensFile: string;
  readonly questionsFile: string;
  readonly pendingFile: string;

  constructor(readonly projectDir: string) {
    const mDir = memoryDir(projectDir);
    this.figmaDir = path.join(mDir, FIGMA_DIR);
    this.importsDir = path.join(this.figmaDir, FIGMA_IMPORTS_DIR);
    this.layersFile = path.join(this.figmaDir, FIGMA_LAYERS_FILE);
    this.tokensFile = path.join(this.figmaDir, FIGMA_TOKENS_FILE);
    this.questionsFile = path.join(mDir, MEMORY_FILES.local, FIGMA_QUESTIONS_FILE);
    this.pendingFile = path.join(mDir, MEMORY_FILES.local, FIGMA_PENDING_FILE);
  }

  get available(): boolean {
    return fs.existsSync(memoryDir(this.projectDir));
  }

  private assertAvailable(): void {
    if (!this.available) {
      throw new FigmaError(`No ${PRODUCT.projectDir}/ in ${this.projectDir}. Run \`${PRODUCT.command} init\` first.`);
    }
  }

  private ensureFigmaDir(): void {
    this.assertAvailable();
    fs.mkdirSync(this.importsDir, { recursive: true });
    ensureLocalDir(this.projectDir);
  }

  snapshotPath(fileKey: string, frameNodeId: string): string {
    const cleanFrame = normalizeFrameNodeId(frameNodeId).replace(/:/g, '-');
    return path.join(this.importsDir, `${fileKey}-${cleanFrame}.json`);
  }

  readLayers(): FigmaLayersFile {
    try {
      const parsed = figmaLayersFileSchema.safeParse(JSON.parse(fs.readFileSync(this.layersFile, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch { /* empty */ }
    return { version: 1, files: {}, layers: {} };
  }

  writeLayers(data: FigmaLayersFile): void {
    this.ensureFigmaDir();
    const valid = figmaLayersFileSchema.parse(data);
    writeAtomic(this.layersFile, `${JSON.stringify(valid, null, 2)}\n`);
  }

  readTokens(): FigmaTokensFile {
    try {
      const parsed = figmaTokensFileSchema.safeParse(JSON.parse(fs.readFileSync(this.tokensFile, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch { /* empty */ }
    return { version: 1, tokens: {} };
  }

  writeTokens(data: FigmaTokensFile): void {
    this.ensureFigmaDir();
    const valid = figmaTokensFileSchema.parse(data);
    writeAtomic(this.tokensFile, `${JSON.stringify(valid, null, 2)}\n`);
  }

  readQuestions(): FigmaQuestionsFile {
    try {
      const parsed = figmaQuestionsFileSchema.safeParse(JSON.parse(fs.readFileSync(this.questionsFile, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch { /* empty */ }
    return { version: 1, questions: [] };
  }

  writeQuestions(data: FigmaQuestionsFile): void {
    this.assertAvailable();
    ensureLocalDir(this.projectDir);
    const valid = figmaQuestionsFileSchema.parse(data);
    writeAtomic(this.questionsFile, `${JSON.stringify(valid, null, 2)}\n`);
  }

  readSnapshot(fileKey: string, frameNodeId: string): FigmaImportSnapshot | null {
    try {
      const parsed = figmaImportSnapshotSchema.safeParse(
        JSON.parse(fs.readFileSync(this.snapshotPath(fileKey, frameNodeId), 'utf8'))
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private listAllSnapshots(): FigmaImportSnapshot[] {
    try {
      if (!fs.existsSync(this.importsDir)) return [];
      const out: FigmaImportSnapshot[] = [];
      for (const file of fs.readdirSync(this.importsDir).sort()) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = figmaImportSnapshotSchema.safeParse(
            JSON.parse(fs.readFileSync(path.join(this.importsDir, file), 'utf8'))
          );
          if (parsed.success) out.push(parsed.data);
        } catch { /* ignore unreadable snapshot */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  private collectTakenRuleFiles(layersFile: FigmaLayersFile): Set<string> {
    const taken = new Set<string>(new DesignStore(this.projectDir).list().map(d => d.file));
    for (const fileInfo of Object.values(layersFile.files)) {
      for (const frameInfo of Object.values(fileInfo.frames)) {
        if (frameInfo.sectionRule) taken.add(frameInfo.sectionRule);
      }
    }
    for (const layer of Object.values(layersFile.layers)) {
      if (layer.match?.rule) taken.add(layer.match.rule);
    }
    return taken;
  }

  private allocateUniqueRuleFile(scope: 'component' | 'section', label: string, taken: Set<string>): string {
    const base = toCaptureName(sanitizeFigmaLabel(label));
    let slug = base;
    let i = 2;
    while (taken.has(figmaCaptureFileName(scope, slug))) {
      slug = `${base}-${i++}`;
    }
    const fileName = figmaCaptureFileName(scope, slug);
    taken.add(fileName);
    return fileName;
  }

  writeSnapshot(snapshot: FigmaImportSnapshot): void {
    this.ensureFigmaDir();
    const valid = figmaImportSnapshotSchema.parse(snapshot);
    writeAtomic(this.snapshotPath(valid.fileKey, valid.frameNodeId), `${JSON.stringify(valid, null, 2)}\n`);
  }

  readPendingDiff(): FigmaPendingDiff | null {
    try {
      const parsed = figmaPendingDiffSchema.safeParse(JSON.parse(fs.readFileSync(this.pendingFile, 'utf8')));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  writePendingDiff(diff: FigmaPendingDiff): void {
    this.assertAvailable();
    ensureLocalDir(this.projectDir);
    const valid = figmaPendingDiffSchema.parse(diff);
    writeAtomic(this.pendingFile, `${JSON.stringify(valid, null, 2)}\n`);
  }

  clearPendingDiff(): void {
    try { fs.unlinkSync(this.pendingFile); } catch { /* ignore */ }
  }

  /** Remove one pending diff item? Helper for merging questions & marking affected layers No rule until confirmed. */
  refreshCodeComponentChanges(now = new Date().toISOString()): FigmaQuestion[] {
    if (!this.available) return [];
    const layersFile = this.readLayers();
    const detected = detectCodeComponentChanges(this.projectDir, layersFile, now);
    if (detected.length === 0) return [];
    let dirty = false;
    for (const q of detected) {
      const layer = layersFile.layers[q.targetId];
      if (layer && layer.status === 'matched') {
        layer.status = 'unmatched';
        dirty = true;
      }
    }
    if (dirty) this.writeLayers(layersFile);
    this.writeQuestions(this.mergeQuestions(detected));
    return detected;
  }

  /** Project CSS tokens read directly from stylesheets (zero network calls). */
  collectProjectTokens(): ProjectTokenCandidate[] {
    const css = findStylesheets(this.projectDir).map(s => s.text).join('\n');
    return css.trim() ? parseTokens(css) : [];
  }

  listMatchedRules(): FigmaMatchedRuleSummary[] {
    const layers = this.readLayers();
    const out: FigmaMatchedRuleSummary[] = [];
    const seenRules = new Set<string>();
    for (const [layerKey, entry] of Object.entries(layers.layers)) {
      const ruleFile = entry.match?.rule;
      if (!ruleFile || seenRules.has(ruleFile)) continue;
      seenRules.add(ruleFile);
      out.push({
        ruleFile,
        layerKey,
        label: entry.label,
        fileKey: entry.fileKey,
        nodeId: entry.nodeId,
        status: entry.status,
        ...(entry.match?.how ? { how: entry.match.how } : {}),
        component: entry.match?.code?.component,
        file: entry.match?.code?.file,
        selector: entry.match?.code?.selector,
        overrides: entry.overrides
      });
    }
    return out;
  }

  getStatus(): FigmaStatusSummary {
    const layers = this.readLayers();
    const tokens = this.readTokens();
    const questions = this.readQuestions();
    const pending = this.readPendingDiff();
    const layerEntries = Object.values(layers.layers);
    const frameCount = Object.values(layers.files).reduce((n, f) => n + Object.keys(f.frames).length, 0);
    return {
      filesCount: Object.keys(layers.files).length,
      framesCount: frameCount,
      layersCount: layerEntries.length,
      tokensCount: Object.keys(tokens.tokens).length,
      questionsCount: questions.questions.length,
      pendingDiffCount: pending ? pending.items.filter(i => i.decision === 'pending').length : 0,
      overridesCount: layerEntries.reduce((n, l) => n + l.overrides.length, 0) +
        Object.values(tokens.tokens).filter(t => Boolean(t.override)).length,
      orphanedCount: layerEntries.filter(l => l.status === 'orphaned').length,
      waitingCount: layerEntries.filter(l => l.status === 'waiting-for-build').length,
      matchedRules: this.listMatchedRules()
    };
  }

  /**
   * Read-only size hints (`{ [layerKey]: { label, sizes[] } }`) from stored frame snapshots
   * for active questions and matched layers (used by the toolbar picker; never triggers network calls).
   */
  layerSizes(): Record<string, FigmaLayerSizeHint> {
    if (!this.available) return {};
    const layersFile = this.readLayers();
    const questionsFile = this.readQuestions();
    const snapCache = new Map<string, FigmaImportSnapshot | null>();
    const loadSnap = (fileKey: string, frameNodeId: string): FigmaImportSnapshot | null => {
      const k = `${fileKey}::${frameNodeId}`;
      if (!snapCache.has(k)) snapCache.set(k, this.readSnapshot(fileKey, frameNodeId));
      return snapCache.get(k) ?? null;
    };
    const distinctSizes = (nodes: readonly { size?: { width: number; height: number } }[]): { width: number; height: number }[] => {
      const seen = new Set<string>();
      const out: { width: number; height: number }[] = [];
      for (const n of nodes) {
        if (!n.size) continue;
        const width = Math.round(n.size.width);
        const height = Math.round(n.size.height);
        if (width <= 0 || height <= 0) continue;
        const key = `${width}x${height}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ width, height });
      }
      return out;
    };

    const result: Record<string, FigmaLayerSizeHint> = {};

    for (const [layerKey, entry] of Object.entries(layersFile.layers)) {
      const snap = loadSnap(entry.fileKey, entry.frame);
      if (!snap) continue;
      const matchingNodes = entry.group
        ? snap.payload.nodes.filter(n => {
            const k = layerIdentityKey(entry.fileKey, n);
            return k === layerKey || layersFile.layers[k]?.group === entry.group;
          })
        : snap.payload.nodes.filter(n => layerIdentityKey(entry.fileKey, n) === layerKey);
      const sizes = distinctSizes(matchingNodes);
      if (sizes.length > 0) {
        result[layerKey] = { label: entry.label, sizes };
      }
    }

    for (const q of questionsFile.questions) {
      if (q.kind !== 'layer-match' && q.kind !== 'group-frames' && q.kind !== 'code-moved' && q.kind !== 'code-renamed') {
        continue;
      }
      const snap = loadSnap(q.fileKey, q.frameNodeId);
      if (!snap) continue;
      const targetKeys = new Set(q.targetId.split(',').filter(Boolean));
      for (const tk of [...targetKeys]) {
        const grp = layersFile.layers[tk]?.group;
        if (!grp) continue;
        for (const [lk, lEntry] of Object.entries(layersFile.layers)) {
          if (lEntry.group === grp && lEntry.fileKey === q.fileKey && lEntry.frame === q.frameNodeId) {
            targetKeys.add(lk);
          }
        }
      }
      const matchingNodes = snap.payload.nodes.filter(n => targetKeys.has(layerIdentityKey(q.fileKey, n)));
      const sizes = distinctSizes(matchingNodes);
      if (sizes.length > 0) {
        const first = matchingNodes[0];
        const label = first ? sanitizeFigmaLabel(first.component?.name ?? first.name) : sanitizeFigmaLabel(q.prompt);
        result[q.targetId] = { label, sizes };
      }
    }

    return result;
  }

  private mergeQuestions(incoming: readonly FigmaQuestion[]): FigmaQuestionsFile {
    const current = this.readQuestions();
    const map = new Map(current.questions.map(q => [q.id, q]));
    for (const q of incoming) {
      map.set(q.id, q);
    }
    const next: FigmaQuestionsFile = { version: 1, questions: [...map.values()] };
    return next;
  }

  private commitAtomicWrites(writes: readonly { filePath: string; content: string }[]): void {
    if (writes.length === 0) return;
    // Deduplicate writes keeping the final content per target path
    const finalMap = new Map<string, string>();
    for (const w of writes) finalMap.set(w.filePath, w.content);

    const priorFiles: { filePath: string; prev: Buffer | null }[] = [];
    const createdDirs: string[] = [];
    const rootBoundary = path.resolve(memoryDir(this.projectDir));

    const recordMissingDirs = (dirPath: string) => {
      const abs = path.resolve(dirPath);
      if (abs.length < rootBoundary.length) return;
      if (fs.existsSync(abs)) return;
      recordMissingDirs(path.dirname(abs));
      if (!createdDirs.includes(abs)) createdDirs.push(abs);
    };

    for (const filePath of finalMap.keys()) {
      const existed = fs.existsSync(filePath);
      priorFiles.push({ filePath, prev: existed ? fs.readFileSync(filePath) : null });
      recordMissingDirs(path.dirname(filePath));
    }

    try {
      for (const [filePath, content] of finalMap.entries()) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        writeAtomic(filePath, content);
      }
    } catch (err) {
      for (const entry of [...priorFiles].reverse()) {
        try {
          if (entry.prev !== null) {
            fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });
            fs.writeFileSync(entry.filePath, entry.prev);
          } else {
            fs.rmSync(entry.filePath, { force: true });
          }
        } catch { /* best-effort rollback */ }
      }
      for (const dirPath of [...createdDirs].reverse()) {
        try {
          if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
            fs.rmdirSync(dirPath);
          }
        } catch { /* best-effort cleanup */ }
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new FigmaError(msg.includes('Nothing was written') ? msg : `${msg} Nothing was written.`);
    }
  }

  private prepareNormalizedDesignWrites(
    payload: FigmaImportPayload,
    layersFile: FigmaLayersFile,
    tokensFile: FigmaTokensFile,
    options: { now: string; role: ReviewerRole; dryRun: boolean }
  ): { writes: { filePath: string; content: string }[]; writtenPaths: string[] } {
    const fileLabel = sanitizeFigmaLabel(payload.figma.fileLabel ?? payload.figma.fileKey);
    const root = payload.nodes.find(n => n.id === payload.figma.frameNodeId);
    const frameLabel = sanitizeFigmaLabel(root?.name ?? payload.figma.frameNodeId);
    const originDetail = `${fileLabel} · frame ${frameLabel} (${payload.figma.frameNodeId}) · imported ${options.now.slice(0, 10)}`;

    // Build confirmed groups map if any layers share a group slug
    const groups = new Map<string, typeof payload.nodes>();
    for (const layer of Object.values(layersFile.layers)) {
      if (!layer.group || layer.fileKey !== payload.figma.fileKey || layer.frame !== payload.figma.frameNodeId) continue;
      const node = payload.nodes.find(n => layerIdentityKey(payload.figma.fileKey, n) === layerIdentityKey(layer.fileKey, {
        id: layer.nodeId,
        component: layer.kind === 'component' && layer.componentKey
          ? { key: layer.componentKey, name: layer.label, remote: true }
          : undefined
      }));
      if (!node) continue;
      const arr = groups.get(layer.group) ?? [];
      arr.push(node);
      groups.set(layer.group, arr);
    }

    const normalized = normalizeFigmaPayload(payload, {
      date: options.now.slice(0, 10),
      layersFile,
      tokensFile,
      ...(groups.size ? { groups } : {}),
      ...(layersFile.files[payload.figma.fileKey]?.frames[payload.figma.frameNodeId]?.sectionRule
        ? { sectionFileName: layersFile.files[payload.figma.fileKey]!.frames[payload.figma.frameNodeId]!.sectionRule }
        : {})
    });

    const writes: { filePath: string; content: string }[] = [];
    const writtenPaths: string[] = [];
    const designStore = new DesignStore(this.projectDir);
    const specStore = new SpecStore(this.projectDir);
    const rulesMetaFile = structuredClone(specStore.readRulesMetaFile());
    const pendingLayerMatches: { layerKey: string; rule: string }[] = [];
    let metaDirty = false;

    const stageCapture = (fileName: string, md: string) => {
      if (options.dryRun) {
        writtenPaths.push(`${PRODUCT.projectDir}/${MEMORY_FILES.design}/${fileName}`);
        return;
      }
      if (!DESIGN_FILE_NAME.test(fileName) || !fileName.endsWith(CAPTURE_EXTENSION)) {
        throw new FigmaError(`Not a capture file name: ${fileName}`);
      }
      const normalizedMd = md.endsWith('\n') ? md : `${md}\n`;
      if (Buffer.byteLength(normalizedMd, 'utf8') > MAX_DESIGN_BYTES) {
        throw new FigmaError(`${fileName} is larger than ${MAX_DESIGN_BYTES / 1024 / 1024} MB.`);
      }
      const parsed = fileName.includes('.collection.') ? parseCollection(normalizedMd) : parseCapture(normalizedMd);
      if (!parsed.ok) {
        throw new FigmaError(`${fileName} is not a capture file Luci can read: ${parsed.error}`);
      }
      if (!designStore.available) {
        throw new FigmaError(`No ${PRODUCT.projectDir}/ in ${this.projectDir}. Run \`${PRODUCT.command} init\` there first.`);
      }
      const existingRaw = designStore.read(fileName);
      const contentChanged = ruleContentChanged(existingRaw, normalizedMd);
      if (contentChanged) {
        specStore.prepareRuleCreated(rulesMetaFile, fileName, {
          origin: 'figma',
          originDetail,
          role: options.role,
          note: `Imported from Figma frame ${frameLabel}`,
          at: options.now,
          contentChanged: true
        });
        writes.push({ filePath: path.join(designStore.dir, fileName), content: normalizedMd });
        metaDirty = true;
      } else if (!rulesMetaFile.rules[fileName]) {
        specStore.prepareRuleCreated(rulesMetaFile, fileName, {
          origin: 'figma',
          originDetail,
          role: options.role,
          note: `Imported from Figma frame ${frameLabel}`,
          at: options.now
        });
        metaDirty = true;
      }
      writtenPaths.push(`${PRODUCT.projectDir}/${MEMORY_FILES.design}/${fileName}`);
    };

    for (const comp of normalized.components) {
      let md = formatCapture(comp.capture, { units: 'px', colors: 'hex' });
      const layerEntry = layersFile.layers[comp.layerKey];
      // Preserve active local overrides cleanly on top of normalized Figma values
      if (layerEntry?.overrides.length) {
        for (const ov of layerEntry.overrides) {
          md = replacePropertyInMarkdown(md, ov.part, ov.property, ov.localValue);
        }
      }
      stageCapture(comp.fileName, md);
      if (layerEntry) {
        pendingLayerMatches.push({ layerKey: comp.layerKey, rule: comp.fileName });
      }
    }

    if (normalized.section) {
      stageCapture(normalized.section.fileName, formatCapture(normalized.section.capture, { units: 'px', colors: 'hex' }));
    }

    // Merge figma-com.system.* files across all imported snapshots instead of replacing earlier imports
    const otherSnapshots = this.listAllSnapshots().filter(
      s => !(s.fileKey === payload.figma.fileKey && normalizeFrameNodeId(s.frameNodeId) === payload.figma.frameNodeId)
    );
    const otherNormalized = otherSnapshots.map(s =>
      normalizeFigmaPayload(s.payload, { date: options.now.slice(0, 10), tokensFile })
    );

    const allTypo = [
      ...otherNormalized.flatMap(n => (n.typography ? [n.typography.capture] : [])),
      ...(normalized.typography ? [normalized.typography.capture] : [])
    ] as TypographySystem[];
    if (allTypo.length > 0) {
      const mergedTypo = mergeFigmaSystemCaptures(allTypo, { captured: options.now.slice(0, 10) });
      stageCapture(figmaCaptureFileName('system', 'typography'), formatCapture(mergedTypo, { units: 'px', colors: 'hex' }));
    }

    const allColor = [
      ...otherNormalized.flatMap(n => (n.color ? [n.color.capture] : [])),
      ...(normalized.color ? [normalized.color.capture] : [])
    ] as ColorSystem[];
    if (allColor.length > 0) {
      const mergedColor = mergeFigmaSystemCaptures(allColor, { captured: options.now.slice(0, 10) });
      stageCapture(figmaCaptureFileName('system', 'color'), formatCapture(mergedColor, { units: 'px', colors: 'hex' }));
    }

    const allSpacing = [
      ...otherNormalized.flatMap(n => (n.spacing ? [n.spacing.capture] : [])),
      ...(normalized.spacing ? [normalized.spacing.capture] : [])
    ] as SpacingSystem[];
    if (allSpacing.length > 0) {
      const mergedSpacing = mergeFigmaSystemCaptures(allSpacing, { captured: options.now.slice(0, 10) });
      stageCapture(figmaCaptureFileName('system', 'spacing'), formatCapture(mergedSpacing, { units: 'px', colors: 'hex' }));
    }

    if (!options.dryRun && (writes.length > 0 || metaDirty)) {
      const validMeta = rulesMetaFileSchema.parse(rulesMetaFile);
      writes.push({ filePath: specStore.metaFile, content: `${JSON.stringify(validMeta, null, 2)}\n` });
    }

    for (const pm of pendingLayerMatches) {
      const layerEntry = layersFile.layers[pm.layerKey];
      if (!layerEntry) continue;
      const targets = layerEntry.group
        ? Object.values(layersFile.layers).filter(
            l => l.group === layerEntry.group && l.fileKey === layerEntry.fileKey && l.frame === layerEntry.frame
          )
        : [layerEntry];
      for (const target of targets) {
        target.match = {
          how: target.match?.how ?? layerEntry.match?.how ?? 'asked',
          ...(target.match?.code
            ? { code: target.match.code }
            : (layerEntry.match?.code ? { code: structuredClone(layerEntry.match.code) } : {})),
          rule: pm.rule,
          confirmedByRole: target.match?.confirmedByRole ?? layerEntry.match?.confirmedByRole ?? options.role,
          confirmedAt: target.match?.confirmedAt ?? layerEntry.match?.confirmedAt ?? options.now
        };
      }
    }

    return { writes, writtenPaths };
  }

  private writeNormalizedToDesignStore(
    payload: FigmaImportPayload,
    layersFile: FigmaLayersFile,
    tokensFile: FigmaTokensFile,
    options: { now: string; role: ReviewerRole; dryRun: boolean }
  ): string[] {
    const prepared = this.prepareNormalizedDesignWrites(payload, layersFile, tokensFile, options);
    if (!options.dryRun) {
      this.commitAtomicWrites(prepared.writes);
    }
    return prepared.writtenPaths;
  }

  /**
   * Import (first run) or re-import (subsequent run) a validated Figma payload into `.luci/`.
   * All-or-nothing: validates and builds every output in memory before writing anything, and rolls
   * back partial writes on error ("Nothing was written").
   */
  importFrame(
    rawPayload: unknown,
    options: {
      dryRun?: boolean;
      codeCandidates?: readonly CodeComponentCandidate[];
      projectTokens?: readonly ProjectTokenCandidate[];
      now?: string;
      role?: ReviewerRole;
    } = {}
  ): FigmaImportReport {
    try {
      this.assertAvailable();
      const validated = validateFigmaPayload(rawPayload);
      if (!validated.ok) {
        throw new FigmaError(validated.error);
      }
      const payload = validated.value;
      const now = options.now ?? new Date().toISOString();
      const dryRun = Boolean(options.dryRun);
      const role = options.role ?? readUserRole();
      const fileKey = payload.figma.fileKey;
      const frameId = normalizeFrameNodeId(payload.figma.frameNodeId);
      const fileLabel = sanitizeFigmaLabel(payload.figma.fileLabel ?? fileKey);
      const root = payload.nodes.find(n => n.id === frameId);
      const frameLabel = sanitizeFigmaLabel(root?.name ?? frameId);

      const prevSnapshot = this.readSnapshot(fileKey, frameId);
      const layersFile = structuredClone(this.readLayers());
      const prevTokens = structuredClone(this.readTokens());

      // Re-import path: frame already imported previously -> compute diff, never silently overwrite values
      if (prevSnapshot) {
        const diff = computeFigmaReimportDiff(prevSnapshot, payload, layersFile, prevTokens, { now });

        // Apply automatic silent updates for Renamed and Back in Figma (same ID), and mark Orphaned -> No rule
        let layersDirty = false;
        let tokensDirty = false;
        for (const item of diff.items) {
          if (item.group === 'renamed' && item.after) {
            if (layersFile.layers[item.targetKey]) {
              const le = layersFile.layers[item.targetKey]!;
              if (le.label !== item.after) {
                le.labelHistory.push(le.label);
                le.label = item.after;
                layersDirty = true;
              }
            } else if (prevTokens.tokens[item.targetKey]) {
              const te = prevTokens.tokens[item.targetKey]!;
              if (te.label !== item.after) {
                te.labelHistory.push(te.label);
                te.label = item.after;
                tokensDirty = true;
              }
            }
          } else if (item.group === 'back-in-figma') {
            const le = layersFile.layers[item.targetKey];
            if (le && le.status === 'orphaned') {
              le.status = le.preOrphanStatus ?? (le.match?.code ? 'matched' : 'unmatched');
              delete le.preOrphanStatus;
              layersDirty = true;
            } else {
              const te = prevTokens.tokens[item.targetKey];
              if (te && te.status === 'orphaned') {
                te.status = te.preOrphanStatus ?? (te.code ? 'mapped' : 'unclear');
                delete te.preOrphanStatus;
                tokensDirty = true;
              }
            }
          } else if (item.group === 'needs-match') {
            const le = layersFile.layers[item.targetKey];
            if (le) {
              if (le.status !== 'orphaned') {
                le.preOrphanStatus = le.status;
              }
              le.status = 'orphaned';
              layersDirty = true;
            } else {
              const te = prevTokens.tokens[item.targetKey];
              if (te) {
                if (te.status !== 'orphaned') {
                  te.preOrphanStatus = te.status;
                }
                te.status = 'orphaned';
                tokensDirty = true;
              }
            }
          }
        }

        const codeChanges = detectCodeComponentChanges(this.projectDir, layersFile, now);
        for (const q of codeChanges) {
          const layer = layersFile.layers[q.targetId];
          if (layer && layer.status === 'matched') {
            layer.status = 'unmatched';
            layersDirty = true;
          }
        }

        const pendingWrites: { filePath: string; content: string }[] = [];
        if (layersDirty) {
          const validLayers = figmaLayersFileSchema.parse(layersFile);
          pendingWrites.push({ filePath: this.layersFile, content: `${JSON.stringify(validLayers, null, 2)}\n` });
        }
        if (tokensDirty) {
          const validTokens = figmaTokensFileSchema.parse(prevTokens);
          pendingWrites.push({ filePath: this.tokensFile, content: `${JSON.stringify(validTokens, null, 2)}\n` });
        }
        const mergedReimportQuestions = codeChanges.length > 0 ? this.mergeQuestions(codeChanges) : this.readQuestions();
        if (codeChanges.length > 0) {
          const validQuestions = figmaQuestionsFileSchema.parse(mergedReimportQuestions);
          pendingWrites.push({ filePath: this.questionsFile, content: `${JSON.stringify(validQuestions, null, 2)}\n` });
        }
        const remainingPending = diff.items.filter(i => i.decision === 'pending').length;
        if (remainingPending === 0) {
          const validSnap = figmaImportSnapshotSchema.parse(diff.snapshot);
          pendingWrites.push({
            filePath: this.snapshotPath(fileKey, frameId),
            content: `${JSON.stringify(validSnap, null, 2)}\n`
          });
        }
        if (diff.items.length > 0) {
          const validDiff = figmaPendingDiffSchema.parse(diff);
          pendingWrites.push({ filePath: this.pendingFile, content: `${JSON.stringify(validDiff, null, 2)}\n` });
        }

        if (!dryRun) {
          this.commitAtomicWrites(pendingWrites);
          if (diff.items.length === 0) {
            this.clearPendingDiff();
          }
        }

        return {
          ok: true,
          dryRun,
          isReimport: true,
          fileKey,
          frameNodeId: frameId,
          fileLabel,
          frameLabel,
          writtenFiles: [],
          questionsCount: mergedReimportQuestions.questions.length,
          questions: codeChanges,
          matchedByName: [],
          matchedByCodeConnect: [],
          diffSummary: formatFigmaDiffSummary(diff.items),
          diffItems: diff.items,
          notes: []
        };
      }

      // First import path
      const questions: FigmaQuestion[] = [];
      const dupOffer = detectDuplicateFileOffer(layersFile, payload);
      if (dupOffer) questions.push(dupOffer.question);

      const projectTokens = options.projectTokens ?? this.collectProjectTokens();
      const tokenRes = matchFigmaTokens(payload, projectTokens, { existing: prevTokens, now });
      questions.push(...tokenRes.questions);

      const groupProposals = proposeSameNameGroups(payload, layersFile, now);
      for (const gp of groupProposals) questions.push(gp.question);

      const codeCandidates = options.codeCandidates ?? scanCodeComponents(this.projectDir);
      const layerRes = matchLayersFirstPass(payload, codeCandidates, layersFile, now);

      const takenRuleFiles = this.collectTakenRuleFiles(layersFile);
      const existingSectionRule = layersFile.files[fileKey]?.frames[frameId]?.sectionRule;
      const sectionRule = existingSectionRule ?? this.allocateUniqueRuleFile('section', frameLabel, takenRuleFiles);
      takenRuleFiles.add(sectionRule);

      // Ensure file & frame record exists with unique section rule filename
      layersFile.files[fileKey] = {
        label: fileLabel,
        frames: {
          ...(layersFile.files[fileKey]?.frames ?? {}),
          [frameId]: {
            label: frameLabel,
            importedAt: now,
            sectionRule
          }
        }
      };

      const matchedByName: FigmaImportReport['matchedByName'] = [];
      const matchedByCodeConnect: FigmaImportReport['matchedByCodeConnect'] = [];
      const nextRuleFile = (label: string) => this.allocateUniqueRuleFile('component', label, takenRuleFiles);

      for (const m of layerRes.matched) {
        const label = sanitizeFigmaLabel(m.node.component?.name ?? m.node.name);
        const existingLayer = layersFile.layers[m.layerKey];
        const ruleFile = existingLayer?.match?.rule ?? nextRuleFile(label);
        const entry: FigmaLayerEntry = {
          kind: m.node.component?.remote ? 'component' : 'node',
          fileKey,
          nodeId: m.node.id,
          ...(m.node.component?.key ? { componentKey: m.node.component.key } : {}),
          frame: frameId,
          label,
          labelHistory: [],
          signature: computeStructureSignature(payload.nodes, m.node.id),
          status: 'matched',
          match: {
            how: m.how,
            code: {
              component: m.component,
              ...(m.file ? { file: m.file } : {}),
              ...(m.selector ? { selector: m.selector } : {})
            },
            rule: ruleFile,
            confirmedByRole: role,
            confirmedAt: now
          },
          overrides: []
        };
        layersFile.layers[m.layerKey] = entry;
        if (m.how === 'code-connect') matchedByCodeConnect.push({ layerKey: m.layerKey, label, component: m.component });
        else matchedByName.push({ layerKey: m.layerKey, label, component: m.component });
      }

      for (const u of layerRes.unmatched) {
        const label = sanitizeFigmaLabel(u.node.component?.name ?? u.node.name);
        const existing = layersFile.layers[u.layerKey];
        const ruleFile = existing?.match?.rule ?? nextRuleFile(label);
        layersFile.layers[u.layerKey] = existing ?? {
          kind: u.node.component?.remote ? 'component' : 'node',
          fileKey,
          nodeId: u.node.id,
          ...(u.node.component?.key ? { componentKey: u.node.component.key } : {}),
          frame: frameId,
          label,
          labelHistory: [],
          signature: computeStructureSignature(payload.nodes, u.node.id),
          status: 'unmatched',
          match: {
            how: 'asked',
            rule: ruleFile,
            confirmedByRole: role,
            confirmedAt: now
          },
          overrides: []
        };
        questions.push(u.question);
      }

      const codeChanges = detectCodeComponentChanges(this.projectDir, layersFile, now);
      for (const q of codeChanges) {
        const layer = layersFile.layers[q.targetId];
        if (layer && layer.status === 'matched') {
          layer.status = 'unmatched';
        }
        questions.push(q);
      }

      const prepared = this.prepareNormalizedDesignWrites(payload, layersFile, tokenRes.tokensFile, {
        now,
        role,
        dryRun
      });

      const validLayers = figmaLayersFileSchema.parse(layersFile);
      const validTokens = figmaTokensFileSchema.parse(tokenRes.tokensFile);
      const validSnapshot = figmaImportSnapshotSchema.parse({
        version: 1,
        fileKey,
        frameNodeId: frameId,
        fileLabel,
        frameLabel,
        importedAt: now,
        payload
      });
      const validQuestions = figmaQuestionsFileSchema.parse(this.mergeQuestions(questions));

      if (!dryRun) {
        const allWrites: { filePath: string; content: string }[] = [
          ...prepared.writes,
          { filePath: this.layersFile, content: `${JSON.stringify(validLayers, null, 2)}\n` },
          { filePath: this.tokensFile, content: `${JSON.stringify(validTokens, null, 2)}\n` },
          {
            filePath: this.snapshotPath(validSnapshot.fileKey, validSnapshot.frameNodeId),
            content: `${JSON.stringify(validSnapshot, null, 2)}\n`
          },
          { filePath: this.questionsFile, content: `${JSON.stringify(validQuestions, null, 2)}\n` }
        ];
        this.commitAtomicWrites(allWrites);
      }

      return {
        ok: true,
        dryRun,
        isReimport: false,
        fileKey,
        frameNodeId: frameId,
        fileLabel,
        frameLabel,
        writtenFiles: prepared.writtenPaths,
        questionsCount: questions.length,
        questions,
        matchedByName,
        matchedByCodeConnect,
        diffSummary: `Imported ${prepared.writtenPaths.length} design file${prepared.writtenPaths.length === 1 ? '' : 's'} from ${frameLabel}.`,
        diffItems: [],
        notes: tokenRes.notes
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FigmaError(msg.includes('Nothing was written') ? msg : `${msg} Nothing was written.`);
    }
  }

  /** Answer one waiting question (from devtool UI or `luci figma answer` CLI; never called by agents over MCP). */
  answerQuestion(input: {
    questionId: string;
    optionId: string;
    customValue?: string;
    selector?: string;
    component?: string;
    file?: string;
    role?: ReviewerRole;
    at?: string;
  }): { remaining: number; question: FigmaQuestion } {
    this.assertAvailable();
    const role = input.role ?? readUserRole();
    const at = input.at ?? new Date().toISOString();
    const qFile = this.readQuestions();
    const q = qFile.questions.find(x => x.id === input.questionId);
    if (!q) throw new FigmaError(`Question not found: ${input.questionId}`);

    const layersFile = this.readLayers();
    const tokensFile = this.readTokens();

    const prunedQuestionTargetIds = new Set<string>();

    if (q.kind === 'layer-match') {
      const layer = layersFile.layers[q.targetId];
      if (layer) {
        const groupMembers = layer.group
          ? Object.entries(layersFile.layers)
              .filter(([, l]) => l.group === layer.group && l.fileKey === layer.fileKey && l.frame === layer.frame)
          : [[q.targetId, layer] as const];

        if (input.optionId === 'skip') {
          for (const [mk, member] of groupMembers) {
            member.status = 'skipped';
            prunedQuestionTargetIds.add(mk);
          }
        } else if (input.optionId === 'waiting-for-build') {
          for (const [mk, member] of groupMembers) {
            member.status = 'waiting-for-build';
            prunedQuestionTargetIds.add(mk);
          }
        } else {
          const opt = q.options.find(o => o.id === input.optionId);
          const looksLikeSel = (s: string) => /^[.#\[]|[>+~:]|\s/.test(s);
          const rawCustom = input.customValue?.trim();
          const rawComp = input.component?.trim();
          let resolvedSelector = input.selector?.trim();
          let resolvedComponent = rawComp && !looksLikeSel(rawComp)
            ? rawComp
            : (rawComp && looksLikeSel(rawComp) && !resolvedSelector ? (resolvedSelector = rawComp, undefined) : undefined);
          if (!resolvedComponent && rawCustom && input.optionId !== 'point') {
            if (looksLikeSel(rawCustom)) {
              resolvedSelector ??= rawCustom;
            } else {
              resolvedComponent = rawCustom;
            }
          }
          if (!resolvedComponent && !resolvedSelector && opt) {
            const optVal = (opt.value ?? opt.label).trim();
            if (optVal && looksLikeSel(optVal)) resolvedSelector = optVal;
            else if (optVal) resolvedComponent = optVal;
          }
          if (!resolvedComponent && !resolvedSelector) {
            throw new FigmaError('Choose a component, selector, Not built yet, or Skip.');
          }
          const sharedRule = layer.match?.rule ?? figmaCaptureFileName('component', 'component');
          for (const [mk, member] of groupMembers) {
            member.status = 'matched';
            member.match = {
              how: 'asked',
              code: {
                ...(resolvedComponent ? { component: resolvedComponent } : {}),
                ...(input.file ? { file: input.file } : opt?.detail ? { file: opt.detail } : {}),
                ...(resolvedSelector ? { selector: resolvedSelector } : {})
              },
              rule: sharedRule,
              confirmedByRole: role,
              confirmedAt: at
            };
            prunedQuestionTargetIds.add(mk);
          }
          // Write selector into the design file when user pointed on page, or clear stale selector on component-only match
          if (sharedRule) {
            if (resolvedSelector) {
              this.patchRuleFrontmatterSelector(sharedRule, resolvedSelector);
            } else if (resolvedComponent) {
              this.removeRuleFrontmatterSelector(sharedRule);
            }
          }
        }
        this.writeLayers(layersFile);
      }
    } else if (q.kind === 'group-frames') {
      const ids = q.targetId.split(',').filter(Boolean);
      const groupSlug = input.optionId === 'one-component' ? (q.options[0]?.value ?? 'grouped') : '';
      const oldRuleFiles = new Set<string>();
      let canonicalMatch: FigmaLayerEntry['match'] | undefined;
      let canonicalStatus: FigmaLayerEntry['status'] | undefined;
      for (const k of ids) {
        const entry = layersFile.layers[k];
        if (!entry) continue;
        if (entry.match?.rule) oldRuleFiles.add(entry.match.rule);
        if (!canonicalMatch && entry.match?.code) {
          canonicalMatch = structuredClone(entry.match);
          canonicalStatus = entry.status;
        }
      }
      if (!canonicalMatch) {
        for (const k of ids) {
          const entry = layersFile.layers[k];
          if (entry?.match) {
            canonicalMatch = structuredClone(entry.match);
            canonicalStatus = entry.status;
            break;
          }
        }
      }
      const primaryRule =
        layersFile.layers[ids[0] ?? '']?.match?.rule
        ?? canonicalMatch?.rule
        ?? (groupSlug ? figmaCaptureFileName('component', groupSlug) : undefined);

      for (const k of ids) {
        const entry = layersFile.layers[k];
        if (!entry) continue;
        entry.group = groupSlug;
        if (groupSlug && primaryRule) {
          if (canonicalStatus === 'matched') entry.status = 'matched';
          entry.match = {
            how: canonicalMatch?.how ?? entry.match?.how ?? 'asked',
            ...(canonicalMatch?.code
              ? { code: structuredClone(canonicalMatch.code) }
              : (entry.match?.code ? { code: structuredClone(entry.match.code) } : {})),
            rule: primaryRule,
            confirmedByRole: canonicalMatch?.confirmedByRole ?? entry.match?.confirmedByRole ?? role,
            confirmedAt: canonicalMatch?.confirmedAt ?? entry.match?.confirmedAt ?? at
          };
        }
      }
      const snap = this.readSnapshot(q.fileKey, q.frameNodeId);
      if (snap && groupSlug) {
        this.writeNormalizedToDesignStore(snap.payload, layersFile, tokensFile, { now: at, role, dryRun: false });
      }
      const finalGroupRule = layersFile.layers[ids[0] ?? '']?.match?.rule ?? primaryRule;
      if (groupSlug && finalGroupRule) {
        for (const k of ids) {
          const entry = layersFile.layers[k];
          if (!entry) continue;
          if (entry.match) {
            entry.match.rule = finalGroupRule;
          } else {
            entry.match = {
              how: canonicalMatch?.how ?? 'asked',
              ...(canonicalMatch?.code ? { code: structuredClone(canonicalMatch.code) } : {}),
              rule: finalGroupRule,
              confirmedByRole: role,
              confirmedAt: at
            };
          }
        }
        // Duplicate layer-match questions for non-primary members are superseded by the group rule
        for (const k of (canonicalStatus === 'matched' ? ids : ids.slice(1))) {
          prunedQuestionTargetIds.add(k);
        }
      }
      this.writeLayers(layersFile);
      if (groupSlug && finalGroupRule) {
        const specStore = new SpecStore(this.projectDir);
        for (const oldRule of oldRuleFiles) {
          if (oldRule !== finalGroupRule) {
            specStore.removeRule(oldRule);
          }
        }
      }
    } else if (q.kind === 'duplicate-file') {
      if (input.optionId === 'reuse') {
        const srcKey = q.targetId;
        for (const [key, srcLayer] of Object.entries(layersFile.layers)) {
          if (srcLayer.fileKey !== srcKey) continue;
          if (key.startsWith('component:')) {
            // Remote library component entries are shared across files; keep their original fileKey intact
            continue;
          }
          const dstKey = key.startsWith('node:')
            ? `node:${q.fileKey}:${srcLayer.nodeId}`
            : key;
          if (dstKey === key) continue;
          const existingDst = layersFile.layers[dstKey];
          const ruleFile = existingDst?.match?.rule ?? srcLayer.match?.rule;
          layersFile.layers[dstKey] = {
            ...srcLayer,
            fileKey: q.fileKey,
            ...(srcLayer.match && ruleFile ? {
              match: { ...srcLayer.match, rule: ruleFile }
            } : {})
          };
          if (srcLayer.match?.code?.selector && ruleFile) {
            this.patchRuleFrontmatterSelector(ruleFile, srcLayer.match.code.selector);
          }
        }
        for (const [tk, srcTok] of Object.entries(tokensFile.tokens)) {
          if (srcTok.fileKey !== srcKey || srcTok.remote || !tk.startsWith('var:')) continue;
          const dstTk = `var:${q.fileKey}:${srcTok.id}`;
          tokensFile.tokens[dstTk] = { ...srcTok, fileKey: q.fileKey };
        }
        this.writeLayers(layersFile);
        this.writeTokens(tokensFile);
      }
    } else if (q.kind === 'token-map' || q.kind === 'new-token' || q.kind === 'field-mismatch' || q.kind === 'font-weight-table') {
      const tok = tokensFile.tokens[q.targetId];
      if (tok) {
        if (input.optionId === 'skip') {
          tok.status = 'skipped';
        } else if (input.optionId === 'keep-value') {
          tok.status = 'skipped';
        } else {
          const opt = q.options.find(o => o.id === input.optionId);
          const cssToken = (input.customValue ?? opt?.value ?? '').trim();
          if (q.kind === 'new-token' && !/^--[\w-]+$/.test(cssToken)) {
            throw new FigmaError('Enter a valid CSS custom property name like --brand-primary.');
          }
          tok.status = 'mapped';
          tok.code = {
            token: /^--[\w-]+$/.test(cssToken) ? cssToken : null,
            how: q.kind === 'new-token' ? 'new-token' : 'asked',
            confirmedByRole: role,
            confirmedAt: at
          };
        }
        this.writeTokens(tokensFile);
        const snap = this.readSnapshot(q.fileKey, q.frameNodeId);
        if (snap) {
          this.writeNormalizedToDesignStore(snap.payload, layersFile, tokensFile, { now: at, role, dryRun: false });
        }
      }
    } else if (q.kind === 'code-moved' || q.kind === 'code-renamed') {
      const layer = layersFile.layers[q.targetId];
      if (layer?.match?.code) {
        if (input.optionId === 'confirm') {
          const opt = q.options.find(o => o.id === input.optionId);
          const chosenVal = (input.customValue ?? opt?.value ?? '').trim();
          if (q.kind === 'code-moved') {
            const nextFile = (input.file ?? chosenVal).trim();
            if (!nextFile) throw new FigmaError('Provide the moved component file path.');
            layer.match.code.file = nextFile;
          } else {
            const nextComp = (input.component ?? chosenVal).trim();
            if (!nextComp) throw new FigmaError('Provide the renamed component name.');
            layer.match.code.component = nextComp;
          }
          layer.status = 'matched';
          layer.match.confirmedByRole = role;
          layer.match.confirmedAt = at;
        } else {
          layer.status = 'unmatched';
        }
        this.writeLayers(layersFile);
      }
    }

    const remainingQuestions = qFile.questions.filter(
      x => x.id !== q.id && !(x.kind === 'layer-match' && prunedQuestionTargetIds.has(x.targetId))
    );
    this.writeQuestions({ version: 1, questions: remainingQuestions });
    return { remaining: remainingQuestions.length, question: q };
  }

  /** Change an already-matched Figma layer's code component or CSS selector (e.g. from "Matched by name" Change button). */
  changeLayerMatch(input: {
    layerKey: string;
    component?: string;
    file?: string;
    selector?: string;
    role?: ReviewerRole;
    at?: string;
  }): FigmaLayerEntry {
    this.assertAvailable();
    const role = input.role ?? readUserRole();
    const at = input.at ?? new Date().toISOString();
    const layersFile = this.readLayers();
    const layer = layersFile.layers[input.layerKey];
    if (!layer) throw new FigmaError(`Unknown Figma layer: ${input.layerKey}`);
    const looksLikeSel = (s: string) => /^[.#\[]|[>+~:]|\s/.test(s);
    const rawComp = input.component?.trim();
    let selector = input.selector?.trim();
    const component = rawComp
      ? (looksLikeSel(rawComp) ? (selector ??= rawComp, undefined) : rawComp)
      : (selector ? undefined : layer.match?.code?.component?.trim());
    const file = input.file?.trim();
    if (!component && !selector) {
      throw new FigmaError('Provide a component name or CSS selector.');
    }
    const ruleFile = layer.match?.rule ?? figmaCaptureFileName('component', toCaptureName(layer.label));
    const members = layer.group
      ? Object.values(layersFile.layers).filter(
          l => l.group === layer.group && l.fileKey === layer.fileKey && l.frame === layer.frame
        )
      : [layer];
    for (const member of members) {
      member.status = 'matched';
      member.match = {
        how: 'asked',
        code: {
          ...(component ? { component } : {}),
          ...(file ? { file } : (layer.match?.code?.file ? { file: layer.match.code.file } : {})),
          ...(selector ? { selector } : {})
        },
        rule: ruleFile,
        confirmedByRole: role,
        confirmedAt: at
      };
    }
    this.writeLayers(layersFile);
    if (selector) {
      this.patchRuleFrontmatterSelector(ruleFile, selector);
    } else if (component) {
      this.removeRuleFrontmatterSelector(ruleFile);
    }
    return layer;
  }

  private patchRuleFrontmatterSelector(ruleFile: string, selector: string): void {
    const store = new DesignStore(this.projectDir);
    const content = store.read(ruleFile);
    if (!content) return;
    const normalized = content.replace(/\r\n/g, '\n');
    const yamlScalar = JSON.stringify(selector);
    const updated = /^selector:/m.test(normalized)
      ? normalized.replace(/^selector:.*$/m, `selector: ${yamlScalar}`)
      : normalized.replace(/^source:.*$/m, m => `${m}\nselector: ${yamlScalar}`);
    store.save(ruleFile, updated);
  }

  private removeRuleFrontmatterSelector(ruleFile: string): void {
    const store = new DesignStore(this.projectDir);
    const content = store.read(ruleFile);
    if (!content) return;
    const normalized = content.replace(/\r\n/g, '\n');
    if (!/^selector:/m.test(normalized)) return;
    const updated = normalized.replace(/^selector:.*\n?/m, '');
    store.save(ruleFile, updated);
  }

  private patchRuleFrontmatterOrigin(ruleFile: string, origin: 'figma' | 'manual'): void {
    const store = new DesignStore(this.projectDir);
    const content = store.read(ruleFile);
    if (!content) return;
    const normalized = content.replace(/\r\n/g, '\n');
    const updated = /^origin:/m.test(normalized)
      ? normalized.replace(/^origin:.*$/m, `origin: ${origin}`)
      : normalized.replace(/^method:.*$/m, m => `${m}\norigin: ${origin}`);
    store.save(ruleFile, updated);
  }

  /**
   * Decide pending re-import diff items (accept, reject = create labelled local override,
   * keep-override, use-figma, remove-override, or rematch orphan).
   */
  decideDiff(input: {
    itemId?: string;
    group?: FigmaDiffGroup;
    action: 'accept' | 'reject' | 'keep-override' | 'use-figma' | 'remove-override' | 'rematch' | 'manual' | 'remove-rule' | 'restore-removed' | 'keep-removed';
    rematchTargetKey?: string;
    confirmSwap?: boolean;
    reason?: string;
    role?: ReviewerRole;
    at?: string;
  }): { remaining: number; pending: FigmaPendingDiff | null } {
    this.assertAvailable();
    const pending = this.readPendingDiff();
    if (!pending) throw new FigmaError('No pending Figma re-import diff.');
    const role = input.role ?? readUserRole();
    if (!REVIEWER_ROLES.includes(role)) throw new FigmaError(`Unknown role: ${role}`);
    const at = input.at ?? new Date().toISOString();

    const targets = pending.items.filter(item =>
      input.itemId ? item.id === input.itemId : input.group ? item.group === input.group : false
    );
    if (targets.length === 0) throw new FigmaError('No matching pending diff items found.');

    const layersFile = this.readLayers();
    const tokensFile = this.readTokens();
    const specStore = new SpecStore(this.projectDir);
    const designStore = new DesignStore(this.projectDir);

    const prevSnap = this.readSnapshot(pending.fileKey, pending.frameNodeId);
    const nextGroups = new Map<string, typeof pending.snapshot.payload.nodes>();
    for (const layer of Object.values(layersFile.layers)) {
      if (!layer.group || layer.fileKey !== pending.fileKey || layer.frame !== pending.frameNodeId) continue;
      const node = pending.snapshot.payload.nodes.find(n => layerIdentityKey(pending.fileKey, n) === layerIdentityKey(layer.fileKey, {
        id: layer.nodeId,
        component: layer.kind === 'component' && layer.componentKey
          ? { key: layer.componentKey, name: layer.label, remote: true }
          : undefined
      }));
      if (!node) continue;
      const arr = nextGroups.get(layer.group) ?? [];
      arr.push(node);
      nextGroups.set(layer.group, arr);
    }
    const nextNormalized = normalizeFigmaPayload(pending.snapshot.payload, {
      date: at.slice(0, 10),
      layersFile,
      tokensFile,
      ...(nextGroups.size ? { groups: nextGroups } : {}),
      ...(layersFile.files[pending.fileKey]?.frames[pending.frameNodeId]?.sectionRule
        ? { sectionFileName: layersFile.files[pending.fileKey]!.frames[pending.frameNodeId]!.sectionRule }
        : {})
    });

    const patchRuleFile = (ruleFile: string, fn: (md: string) => string, note: string) => {
      const existing = designStore.read(ruleFile);
      if (!existing) return;
      const updated = fn(existing);
      if (updated !== existing) {
        designStore.save(ruleFile, updated);
        specStore.recordRuleCreated(ruleFile, { origin: 'figma', role, note, at });
      }
    };

    const acceptedTokenKeys = new Set<string>();
    const acceptedNewLayerKeys = new Set<string>();
    const takenFiles = this.collectTakenRuleFiles(layersFile);

    for (const item of targets) {
      if (item.group === 'needs-match' && (input.action === 'accept' || input.action === 'reject')) {
        throw new FigmaError('Needs a match items cannot be accepted or rejected. Choose "Use this one", "Keep as a manual rule", or "Remove the rule".');
      }
      if (input.action === 'reject') {
        const reason = (input.reason ?? '').trim();
        if (!reason) throw new FigmaError('A reason is required when rejecting a Figma change (it creates a local override).');
        item.decision = 'rejected';
        item.reason = reason;
        const tk = tokensFile.tokens[item.targetKey];
        if (tk && item.group === 'tokens-changed') {
          const figmaVal = item.after ?? '';
          const localVal = item.before ?? tk.value;
          tk.value = localVal;
          tk.override = {
            figmaValue: figmaVal,
            localValue: localVal,
            reason,
            role,
            at
          };
          const propName = tk.code?.token ?? tk.label;
          const affectedFiles = new Set(item.affectedComponents ?? []);
          for (const layer of Object.values(layersFile.layers)) {
            const rule = layer.match?.rule;
            if (!rule || (affectedFiles.size > 0 && !affectedFiles.has(rule))) continue;
            layer.overrides = [
              ...layer.overrides.filter(o => !(o.part === 'tokens' && o.property === propName)),
              {
                part: 'tokens',
                property: propName,
                figmaValue: figmaVal,
                localValue: localVal,
                reason,
                role,
                at
              }
            ];
            specStore.recordFigmaOverride(rule, {
              part: 'tokens',
              property: propName,
              reason,
              role,
              note: `Kept ${localVal} instead of Figma's ${figmaVal}`,
              at
            });
          }
          continue;
        }

        const layer = layersFile.layers[item.targetKey];
        if (layer && item.property && item.before !== undefined && item.after !== undefined) {
          const partName = item.part ?? 'container';
          layer.overrides = [
            ...layer.overrides.filter(o => !(o.part === partName && o.property === item.property)),
            {
              part: partName,
              property: item.property,
              figmaValue: item.after,
              localValue: item.before,
              reason,
              role,
              at
            }
          ];
          if (layer.match?.rule) {
            specStore.recordFigmaOverride(layer.match.rule, {
              part: partName,
              property: item.property,
              reason,
              role,
              note: `Kept ${item.before} instead of Figma's ${item.after}`,
              at
            });
          }
        }
      } else if (input.action === 'accept' || input.action === 'use-figma') {
        item.decision = input.action === 'use-figma' ? 'used-figma' : 'accepted';
        const tk = tokensFile.tokens[item.targetKey];
        if (tk && (item.group === 'tokens-changed' || item.id.startsWith('diff:tok-ov:'))) {
          const nextVal = item.id.startsWith('diff:tok-ov:')
            ? (item.before ?? tk.value)
            : (item.after ?? tk.value);
          tk.value = nextVal;
          if (input.action === 'use-figma') {
            delete tk.override;
            const propName = tk.code?.token ?? tk.label;
            for (const layer of Object.values(layersFile.layers)) {
              layer.overrides = layer.overrides.filter(o => !(o.part === 'tokens' && o.property === propName));
            }
          }
          acceptedTokenKeys.add(item.targetKey);
          continue;
        }
        if (item.id.startsWith('diff:tok-new:')) {
          const nextVar = pending.snapshot.payload.variables.find(
            v => tokenIdentityKey(pending.fileKey, v) === item.targetKey
          );
          if (nextVar) {
            tokensFile.tokens[item.targetKey] = {
              id: nextVar.id,
              ...(nextVar.key ? { key: nextVar.key } : {}),
              fileKey: pending.fileKey,
              remote: nextVar.remote,
              label: sanitizeFigmaLabel(nextVar.name, 160),
              labelHistory: [],
              collection: sanitizeFigmaLabel(nextVar.collection, 160),
              mode: sanitizeFigmaLabel(nextVar.mode, 100),
              type: nextVar.type,
              value: item.after ?? String(nextVar.value),
              aliasOf: null,
              status: 'new-pending'
            };
          }
          continue;
        }
        if (item.id.startsWith('diff:layer-new:')) {
          acceptedNewLayerKeys.add(item.targetKey);
          continue;
        }
        const layer = layersFile.layers[item.targetKey];
        if (layer && input.action === 'use-figma' && item.property) {
          layer.overrides = layer.overrides.filter(o => !(o.part === (item.part ?? 'container') && o.property === item.property));
        }
        const ruleFile = layer?.match?.rule ?? item.ruleFile;
        const compOut = nextNormalized.components.find(c => c.layerKey === item.targetKey);
        if (ruleFile && item.property) {
          const partName = item.part ?? 'container';
          const nextMd = compOut ? formatCapture(compOut.capture, { units: 'px', colors: 'hex' }) : null;
          const nextPropVal = nextMd ? extractPropertyFromMarkdown(nextMd, partName, item.property) : null;
          patchRuleFile(
            ruleFile,
            md => nextPropVal
              ? replacePropertyInMarkdown(md, partName, item.property!, nextPropVal)
              : removePropertyFromMarkdown(md, partName, item.property!),
            `Accepted Figma change on ${partName} ${item.property}`
          );
        } else if (ruleFile && compOut) {
          const nextFormatted = formatCapture(compOut.capture, { units: 'px', colors: 'hex' });
          const nextNorm = (nextFormatted.endsWith('\n') ? nextFormatted : `${nextFormatted}\n`).replace(/\r\n/g, '\n');
          const prevRaw = designStore.read(ruleFile);
          if (ruleContentChanged(prevRaw, nextNorm)) {
            designStore.save(ruleFile, nextFormatted);
            specStore.recordRuleCreated(ruleFile, { origin: 'figma', role, note: 'Accepted Figma re-import change', at });
          }
        }
      } else if (input.action === 'keep-override') {
        item.decision = 'kept-override';
      } else if (input.action === 'remove-override') {
        item.decision = 'used-figma';
        const tk = tokensFile.tokens[item.targetKey];
        if (tk && item.id.startsWith('diff:tok-ov:')) {
          tk.value = item.before ?? tk.value;
          delete tk.override;
          const propName = tk.code?.token ?? tk.label;
          for (const layer of Object.values(layersFile.layers)) {
            layer.overrides = layer.overrides.filter(o => !(o.part === 'tokens' && o.property === propName));
          }
          acceptedTokenKeys.add(item.targetKey);
          continue;
        }
        const layer = layersFile.layers[item.targetKey];
        if (layer && item.property) {
          layer.overrides = layer.overrides.filter(o => !(o.part === (item.part ?? 'container') && o.property === item.property));
          const ruleFile = layer.match?.rule ?? item.ruleFile;
          const compOut = nextNormalized.components.find(c => c.layerKey === item.targetKey);
          if (ruleFile && compOut) {
            const nextMd = formatCapture(compOut.capture, { units: 'px', colors: 'hex' });
            const partName = item.part ?? 'container';
            const nextPropVal = extractPropertyFromMarkdown(nextMd, partName, item.property);
            patchRuleFile(
              ruleFile,
              md => nextPropVal
                ? replacePropertyInMarkdown(md, partName, item.property!, nextPropVal)
                : removePropertyFromMarkdown(md, partName, item.property!),
              `Removed local override on ${partName} ${item.property}`
            );
          }
        }
      } else if (input.action === 'rematch') {
        const newKey = input.rematchTargetKey ?? item.suggestions?.[0]?.value;
        if (!newKey) throw new FigmaError('Select a replacement Figma layer or variable.');
        item.decision = 'rematched';
        const oldLayer = layersFile.layers[item.targetKey];
        const oldTok = !oldLayer ? tokensFile.tokens[item.targetKey] : undefined;
        if (oldLayer) {
          const matchedNode = pending.snapshot.payload.nodes.find(n => layerIdentityKey(pending.fileKey, n) === newKey);
          if (!matchedNode) {
            throw new FigmaError(`Replacement Figma layer "${newKey}" is not in this import's nodes.`);
          }
          const existingTargetLayer = newKey !== item.targetKey ? layersFile.layers[newKey] : undefined;
          if (existingTargetLayer && !input.confirmSwap) {
            throw new FigmaError(
              `Figma layer "${newKey}" already belongs to another rule (${existingTargetLayer.label}). Confirm swapping it to replace that match.`,
              FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED
            );
          }
          const parsedNodeId = matchedNode.id;
          const nextLabel = sanitizeFigmaLabel(matchedNode.component?.name ?? matchedNode.name);
          layersFile.layers[newKey] = {
            ...oldLayer,
            kind: matchedNode.component?.remote ? 'component' : oldLayer.kind,
            nodeId: parsedNodeId,
            ...(matchedNode.component?.key ? { componentKey: matchedNode.component.key } : {}),
            label: nextLabel,
            labelHistory: nextLabel !== oldLayer.label ? [...oldLayer.labelHistory, oldLayer.label] : [...oldLayer.labelHistory],
            signature: computeStructureSignature(pending.snapshot.payload.nodes, matchedNode.id),
            status: 'matched',
            match: oldLayer.match
              ? { ...oldLayer.match, how: 'rematched', confirmedByRole: role, confirmedAt: at }
              : undefined
          };
          if (existingTargetLayer && newKey !== item.targetKey && existingTargetLayer.match?.rule) {
            this.patchRuleFrontmatterOrigin(existingTargetLayer.match.rule, 'manual');
            specStore.recordRuleCreated(existingTargetLayer.match.rule, {
              origin: 'manual',
              originDetail: `Manual rule after ${oldLayer.label} took its Figma match`,
              role,
              note: `Replaced when ${oldLayer.label} took the match on ${nextLabel} (${newKey})`,
              at
            });
          }
          if (newKey !== item.targetKey) {
            delete layersFile.layers[item.targetKey];
          }
          const compOut = nextNormalized.components.find(c => c.layerKey === newKey);
          const ruleFile = oldLayer.match?.rule;
          if (ruleFile && compOut) {
            let md = formatCapture(compOut.capture, { units: 'px', colors: 'hex' });
            for (const ov of oldLayer.overrides) {
              md = replacePropertyInMarkdown(md, ov.part, ov.property, ov.localValue);
            }
            designStore.save(ruleFile, md);
          }
          if (ruleFile) {
            specStore.recordRuleCreated(ruleFile, {
              origin: 'figma',
              role,
              note: `Matched to new Figma layer ${parsedNodeId}, was ${oldLayer.nodeId}`,
              at
            });
          }
        } else if (oldTok) {
          const nextVar = pending.snapshot.payload.variables.find(v => tokenIdentityKey(pending.fileKey, v) === newKey);
          if (!nextVar) {
            throw new FigmaError(`Replacement Figma variable "${newKey}" is not in this import's variables.`);
          }
          const existingTargetTok = newKey !== item.targetKey ? tokensFile.tokens[newKey] : undefined;
          if (existingTargetTok && !input.confirmSwap) {
            throw new FigmaError(
              `Figma variable "${newKey}" already belongs to another token (${existingTargetTok.label}). Confirm swapping it to replace that match.`,
              FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED
            );
          }
          const nextLabel = sanitizeFigmaLabel(nextVar.name, 160);
          tokensFile.tokens[newKey] = {
            ...oldTok,
            id: nextVar.id,
            ...(nextVar.key ? { key: nextVar.key } : {}),
            remote: nextVar.remote,
            label: nextLabel,
            labelHistory: nextLabel !== oldTok.label ? [...oldTok.labelHistory, oldTok.label] : [...oldTok.labelHistory],
            collection: sanitizeFigmaLabel(nextVar.collection, 160),
            mode: sanitizeFigmaLabel(nextVar.mode, 100),
            value: formatVariableValue(nextVar, pending.snapshot.payload.variables),
            status: oldTok.code ? 'mapped' : 'unclear'
          };
          if (newKey !== item.targetKey) {
            delete tokensFile.tokens[item.targetKey];
          }
          acceptedTokenKeys.add(newKey);
        } else {
          throw new FigmaError(`Target "${item.targetKey}" is no longer mapped.`);
        }
      } else if (input.action === 'manual') {
        item.decision = 'manual';
        const oldLayer = layersFile.layers[item.targetKey];
        if (oldLayer) {
          if (oldLayer.match?.rule) {
            this.patchRuleFrontmatterOrigin(oldLayer.match.rule, 'manual');
            specStore.recordRuleCreated(oldLayer.match.rule, {
              origin: 'manual',
              originDetail: `Kept as manual rule (was Figma ${oldLayer.label})`,
              role,
              note: 'Kept as a manual rule after Figma layer disappeared',
              at
            });
          }
          delete layersFile.layers[item.targetKey];
        } else if (tokensFile.tokens[item.targetKey]) {
          delete tokensFile.tokens[item.targetKey];
        }
      } else if (input.action === 'remove-rule') {
        item.decision = 'removed';
        const oldLayer = layersFile.layers[item.targetKey];
        if (oldLayer?.match?.rule) {
          designStore.remove(oldLayer.match.rule);
          new SpecStore(this.projectDir).removeRuleMeta(oldLayer.match.rule);
        }
        delete layersFile.layers[item.targetKey];
        delete tokensFile.tokens[item.targetKey];
      } else if (input.action === 'keep-removed') {
        item.decision = 'kept-removed';
        const rem = layersFile.removed?.[item.targetKey];
        if (rem) {
          rem.keptRemoved = true;
          rem.figmaFingerprint = computeRemovedLayersFingerprint(pending.snapshot.payload, rem.layers);
        }
      } else if (input.action === 'restore-removed') {
        item.decision = 'restored';
        const rem = layersFile.removed?.[item.targetKey];
        if (!rem) throw new FigmaError(`Removed Figma rule "${item.targetKey}" is no longer recorded.`);
        const restoredGroups = new Map<string, typeof pending.snapshot.payload.nodes>();
        for (const layer of rem.layers) {
          const lk = layerIdentityKey(layer.fileKey, {
            id: layer.nodeId,
            component: layer.kind === 'component' && layer.componentKey
              ? { key: layer.componentKey, name: layer.label, remote: true }
              : undefined
          });
          const restoredStatus = layer.status === 'orphaned'
            ? (layer.preOrphanStatus ?? (layer.match?.code ? 'matched' : 'unmatched'))
            : layer.status;
          const restoredLayer: FigmaLayerEntry = {
            ...structuredClone(layer),
            status: restoredStatus
          };
          delete restoredLayer.preOrphanStatus;
          layersFile.layers[lk] = restoredLayer;
          if (restoredLayer.group) {
            const node = pending.snapshot.payload.nodes.find(n => layerIdentityKey(pending.fileKey, n) === lk)
              ?? pending.snapshot.payload.nodes.find(n => n.id === restoredLayer.nodeId);
            if (node) {
              const arr = restoredGroups.get(restoredLayer.group) ?? [];
              arr.push(node);
              restoredGroups.set(restoredLayer.group, arr);
            }
          }
        }
        if (layersFile.removed) {
          delete layersFile.removed[item.targetKey];
          if (Object.keys(layersFile.removed).length === 0) delete layersFile.removed;
        }
        const restoredNorm = normalizeFigmaPayload(pending.snapshot.payload, {
          date: at.slice(0, 10),
          layersFile,
          tokensFile,
          ...(restoredGroups.size ? { groups: restoredGroups } : {})
        });
        const compOut = restoredNorm.components.find(c => c.fileName === rem.ruleFile)
          ?? restoredNorm.components.find(c =>
            rem.layers.some(rl =>
              layerIdentityKey(rl.fileKey, {
                id: rl.nodeId,
                component: rl.kind === 'component' && rl.componentKey
                  ? { key: rl.componentKey, name: rl.label, remote: true }
                  : undefined
              }) === c.layerKey
            )
          );
        if (compOut) {
          let md = formatCapture(compOut.capture, { units: 'px', colors: 'hex' });
          for (const rl of rem.layers) {
            for (const ov of rl.overrides) {
              md = replacePropertyInMarkdown(md, ov.part, ov.property, ov.localValue);
            }
          }
          const restoredMeta = {
            origin: 'figma' as const,
            originDetail: rem.previousMeta?.originDetail ?? `Restored from Figma frame ${pending.snapshot.frameLabel}`,
            confirmedByRole: role,
            confirmedAt: at,
            history: [
              ...(rem.previousMeta?.history ?? []),
              {
                kind: 'restored' as const,
                origin: 'figma' as const,
                role,
                at,
                note: 'Restored from Figma re-import'
              }
            ]
          };
          specStore.restoreRule({ fileName: rem.ruleFile, markdown: md, meta: restoredMeta });
        }
      }
    }

    // Apply accepted token changes strictly onto prevSnap payload (never applying undecided node changes)
    if (acceptedTokenKeys.size > 0) {
      const basePayload = structuredClone(prevSnap?.payload ?? pending.snapshot.payload);
      const nextVarsByKey = new Map(
        pending.snapshot.payload.variables.map(v => [tokenIdentityKey(pending.fileKey, v), v])
      );
      basePayload.variables = basePayload.variables.map(v => {
        const tk = tokenIdentityKey(pending.fileKey, v);
        if (!acceptedTokenKeys.has(tk)) return v;
        return nextVarsByKey.get(tk) ?? v;
      });
      this.writeNormalizedToDesignStore(basePayload, layersFile, tokensFile, {
        now: at,
        role,
        dryRun: false
      });
    }

    // Add ONLY accepted new-in-figma component layers cleanly without disturbing undecided items
    for (const newKey of acceptedNewLayerKeys) {
      const compOut = nextNormalized.components.find(c => c.layerKey === newKey);
      const nextNode = pending.snapshot.payload.nodes.find(n => layerIdentityKey(pending.fileKey, n) === newKey);
      if (!compOut || !nextNode) continue;
      const label = sanitizeFigmaLabel(nextNode.component?.name ?? nextNode.name);
      const ruleFile = this.allocateUniqueRuleFile('component', label, takenFiles);
      layersFile.layers[newKey] = {
        kind: nextNode.component?.remote ? 'component' : 'node',
        fileKey: pending.fileKey,
        nodeId: nextNode.id,
        ...(nextNode.component?.key ? { componentKey: nextNode.component.key } : {}),
        frame: pending.frameNodeId,
        label,
        labelHistory: [],
        signature: computeStructureSignature(pending.snapshot.payload.nodes, nextNode.id),
        status: 'unmatched',
        match: {
          how: 'asked',
          rule: ruleFile,
          confirmedByRole: role,
          confirmedAt: at
        },
        overrides: []
      };
      const md = formatCapture({ ...compOut.capture, meta: { ...compOut.capture.meta, name: ruleFile.replace(/^figma-com\.component\./, '').replace(/\.design\.md$/, '') } }, { units: 'px', colors: 'hex' });
      designStore.save(ruleFile, md);
      specStore.recordRuleCreated(ruleFile, { origin: 'figma', role, note: `Added new Figma component ${label}`, at });
    }

    this.writeLayers(layersFile);
    this.writeTokens(tokensFile);

    const remaining = pending.items.filter(i => i.decision === 'pending').length;
    if (remaining === 0) {
      this.writeSnapshot(pending.snapshot);
      this.clearPendingDiff();
      return { remaining: 0, pending: null };
    }
    this.writePendingDiff(pending);
    return { remaining, pending };
  }

  /** Keep a labelled local override directly on a Figma-sourced rule (On spec req. 24). */
  applyLocalOverride(input: {
    ruleFile: string;
    part: string;
    property: string;
    localValue: string;
    reason: string;
    role?: ReviewerRole;
    at?: string;
  }): FigmaLayerOverride {
    this.assertAvailable();
    const role = input.role ?? readUserRole();
    const reason = input.reason.trim();
    if (!reason) throw new FigmaError('A reason is required to keep a local override.');
    const at = input.at ?? new Date().toISOString();
    const normRule = path.basename(input.ruleFile);

    const layersFile = this.readLayers();
    const entry = Object.values(layersFile.layers).find(l => l.match?.rule === normRule);
    if (!entry) throw new FigmaError(`No Figma layer binding found for rule ${normRule}`);

    const designStore = new DesignStore(this.projectDir);
    const md = designStore.read(normRule);
    if (!md) throw new FigmaError(`Design rule file not found: ${normRule}`);
    const spec = readComponentFile(md);
    const currentProp = spec.ok
      ? spec.value.parts.find(p => p.part === input.part)?.styles.find(s => s.property === input.property)?.value
      : undefined;

    const override: FigmaLayerOverride = {
      part: input.part,
      property: input.property,
      figmaValue: currentProp ?? 'unset',
      localValue: input.localValue,
      reason,
      role,
      at
    };

    entry.overrides = [
      ...entry.overrides.filter(o => !(o.part === input.part && o.property === input.property)),
      override
    ];
    this.writeLayers(layersFile);

    const updatedMd = replacePropertyInMarkdown(md, input.part, input.property, input.localValue);
    designStore.save(normRule, updatedMd);

    new SpecStore(this.projectDir).recordFigmaOverride(normRule, {
      part: input.part,
      property: input.property,
      reason,
      role,
      note: `Local override ${input.property}: ${input.localValue} (${reason})`,
      at
    });

    return override;
  }

  /** Archive removed Figma rule bindings (preserving group & match state for Undo and re-import restore). */
  removeRuleBinding(ruleFile: string): Record<string, FigmaLayerEntry> {
    if (!this.available) return {};
    const key = ruleFile.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
    const layersFile = this.readLayers();
    const removedLayerKeys = new Set<string>();
    const removedEntries: Record<string, FigmaLayerEntry> = {};
    for (const [layerKey, layer] of Object.entries(layersFile.layers)) {
      if (layer.match?.rule === key) {
        removedEntries[layerKey] = structuredClone(layer);
        delete layersFile.layers[layerKey];
        removedLayerKeys.add(layerKey);
      }
    }
    if (removedLayerKeys.size === 0) return {};
    const entries = Object.values(removedEntries);
    const rep = entries[0]!;
    const snap = this.readSnapshot(rep.fileKey, rep.frame);
    const figmaFingerprint = snap ? computeRemovedLayersFingerprint(snap.payload, entries) : undefined;
    const previousMeta = new SpecStore(this.projectDir).readRulesMetaFile().rules[key] ?? undefined;
    layersFile.removed = {
      ...(layersFile.removed ?? {}),
      [key]: {
        ruleFile: key,
        fileKey: rep.fileKey,
        frame: rep.frame,
        label: rep.label,
        layers: entries,
        ...(figmaFingerprint ? { figmaFingerprint } : {}),
        ...(previousMeta ? { previousMeta } : {})
      }
    };
    this.writeLayers(layersFile);
    const questionsFile = this.readQuestions();
    const nextQuestions = questionsFile.questions.filter(q => !removedLayerKeys.has(q.targetId));
    if (nextQuestions.length !== questionsFile.questions.length) {
      this.writeQuestions({ ...questionsFile, questions: nextQuestions });
    }
    return removedEntries;
  }

  /** Restore Figma layer bindings for a rule restored via Undo. */
  restoreRuleBinding(ruleFile: string, fallbackLayers?: Record<string, FigmaLayerEntry>): void {
    if (!this.available) return;
    const key = ruleFile.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');
    const layersFile = this.readLayers();
    const archived = layersFile.removed?.[key];
    let changed = false;
    if (fallbackLayers && Object.keys(fallbackLayers).length > 0) {
      for (const [lk, layer] of Object.entries(fallbackLayers)) {
        layersFile.layers[lk] = structuredClone(layer);
        changed = true;
      }
    } else if (archived) {
      for (const layer of archived.layers) {
        const lk = layerIdentityKey(layer.fileKey, {
          id: layer.nodeId,
          component: layer.kind === 'component' && layer.componentKey
            ? { key: layer.componentKey, name: layer.label, remote: true }
            : undefined
        });
        layersFile.layers[lk] = structuredClone(layer);
        changed = true;
      }
    }
    if (archived && layersFile.removed) {
      delete layersFile.removed[key];
      if (Object.keys(layersFile.removed).length === 0) delete layersFile.removed;
      changed = true;
    }
    if (changed) {
      this.writeLayers(layersFile);
    }
    const pending = this.readPendingDiff();
    if (pending) {
      const nextItems = pending.items.filter(i => !(i.group === 'removed-in-luci' && i.targetKey === key));
      if (nextItems.length !== pending.items.length) {
        if (nextItems.length === 0) {
          this.clearPendingDiff();
        } else {
          this.writePendingDiff({ ...pending, items: nextItems });
        }
      }
    }
  }
}

/** Extract `<value>` (+ optional token) for one property inside an Anatomy line. */
function extractPropertyFromMarkdown(markdown: string, part: string, property: string): string | null {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const prefix = `- ${part} `;
  const esc = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const propRe = new RegExp(`(?:^|[,;]\\s*)\\b${esc}\\s+([^,;]+)`);
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const colon = line.indexOf(': ');
    if (colon === -1) continue;
    const styles = line.slice(colon + 2);
    const m = propRe.exec(styles);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

/** Remove a single property from an Anatomy line inside a `.design.md` file cleanly. */
function removePropertyFromMarkdown(markdown: string, part: string, property: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const prefix = `- ${part} `;
  const esc = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const propRe = new RegExp(`(?:,\\s*)?\\b${esc}\\s+[^,;]+(?:,\\s*)?`, 'g');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith(prefix)) continue;
    const colon = line.indexOf(': ');
    if (colon === -1) continue;
    const before = line.slice(0, colon + 2);
    const styles = line.slice(colon + 2).replace(propRe, match =>
      match.startsWith(',') && match.trimEnd().endsWith(',') ? ', ' : ''
    ).replace(/^[,\s]+|[,\s]+$/g, '');
    lines[i] = `${before}${styles || 'no styles of its own'}`;
    break;
  }
  return lines.join('\n');
}

/** Update a single property value in an Anatomy line inside a `.design.md` file cleanly. */
function replacePropertyInMarkdown(markdown: string, part: string, property: string, nextValue: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const prefix = `- ${part} `;
  const esc = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const propRe = new RegExp(`(\\b${esc}\\s+)([^,;]+)(?=[,;]|$)`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith(prefix)) continue;
    const colon = line.indexOf(': ');
    if (colon === -1) continue;
    const before = line.slice(0, colon + 2);
    const styles = line.slice(colon + 2);
    lines[i] = propRe.test(styles)
      ? before + styles.replace(propRe, `$1${nextValue}`)
      : before + (styles ? `${styles}, ${property} ${nextValue}` : `${property} ${nextValue}`);
    break;
  }
  return lines.join('\n');
}

/** Strip frontmatter `captured:` so date-only differences do not count as rule content changes. */
function stripFrontmatterCaptured(markdown: string): string {
  const norm = markdown.replace(/\r\n/g, '\n');
  const withTrailing = norm.endsWith('\n') ? norm : `${norm}\n`;
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(withTrailing);
  if (!m) return withTrailing;
  const fmLines = m[1]!.split('\n').filter(line => !/^captured:\s*/.test(line));
  return `---\n${fmLines.join('\n')}\n---\n${m[2]!}`;
}

function ruleContentChanged(existingRaw: string | null, nextMarkdown: string): boolean {
  if (existingRaw === null) return true;
  return stripFrontmatterCaptured(existingRaw) !== stripFrontmatterCaptured(nextMarkdown);
}
