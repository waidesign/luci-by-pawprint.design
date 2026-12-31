import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BLINK_SHIM_REL, initProject, installAgentHooks, writeBlinkShim } from '@luci-dev/brain';
import {
  blinkContextGetResponseSchema,
  blinkContextPostResponseSchema,
  blinkContextToClassifyFields,
  blinkRecordsResponseSchema,
  blinkSummarySchema,
  classifyBlinkCollateral,
  type BlinkElementState
} from '@luci-dev/format/capture';
import { SkillRegistry } from '@luci-dev/skills';
import { BRIDGE_HEADER, startBridge } from './bridge.js';
import {
  BLINK_SUMMARY_FILE,
  EDITED_FILES_FILE,
  PIECE_MAX_AGE_MS,
  evaluateBlinkContext,
  getBlinkRecords,
  readBlinkEditRecords,
  readBlinkEditRecordsCached,
  writeBlinkSummary,
  toProjectRelativeBlinkPath
} from '../src/serve/blinkContext.js';

const temps: string[] = [];

async function makeViteProject(files: Record<string, string> = {}): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-ctx-'));
  temps.push(dir);
  const baseFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'vite-react-app',
      scripts: { dev: 'vite' },
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^6.0.0' }
    }, null, 2),
    'vite.config.ts': 'export default {};\n',
    'index.html': '<!doctype html><html><body><div id="root"></div></body></html>\n',
    'src/main.tsx': "import './index.css';\nimport './Card';\n",
    'src/index.css': 'body { margin: 0; }\n',
    'src/Card.tsx': "import './Card.css';\nexport function Card() { return null; }\n",
    'src/Card.css': '.card { padding: 12px; }\n',
    ...files
  };
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  await initProject(dir, { registry: new SkillRegistry({ user: false }) });
  return dir;
}

function makeEl(overrides: Partial<BlinkElementState> & { name: string; selector: string }): BlinkElementState {
  return {
    structuralKey: `root|${overrides.name}||${overrides.sourceFile ?? 'src/Card.tsx'}|0`,
    parentKey: 'root',
    component: overrides.name,
    sourceFile: overrides.sourceFile === undefined ? 'src/Card.tsx' : overrides.sourceFile,
    ownerFiles: overrides.ownerFiles ?? ['src/Card.tsx'],
    rect: { left: 0, top: 0, width: 100, height: 40 },
    domOrder: 0,
    declared: {},
    styles: {},
    classes: [],
    attributes: {},
    ownText: '',
    ...overrides
  };
}

function writeJsonl(file: string, records: readonly Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''), 'utf8');
}

function setMtime(file: string, ms: number): void {
  const sec = ms / 1000;
  fs.utimesSync(file, sec, sec);
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('edit-record reader, piece lifecycle, and Windows rename retries (v0.9 §3.2.2)', () => {
  it('reads edited-files.jsonl without renaming when under trim threshold and renames into a piece only when trimming', async () => {
    const dir = await makeViteProject();
    const localDir = path.join(dir, '.luci', 'local');
    const activePath = path.join(localDir, EDITED_FILES_FILE);
    const now = 1_700_000_000_000;

    writeJsonl(activePath, [
      { file: 'src/Card.tsx', serverAt: now - 500, agent: 'claude', tool: 'Edit' }
    ]);

    const firstRead = await readBlinkEditRecords(dir, now - 2000, { now: () => now, trimLineThreshold: 3 });
    expect(firstRead).toMatchObject({ ok: true, trimmedToPiece: false });
    if (firstRead.ok) expect(firstRead.records.map(r => r.file)).toEqual(['src/Card.tsx']);
    expect(fs.existsSync(activePath)).toBe(true);
    expect(fs.readdirSync(localDir).some(f => /^edited-files\.\d+-\d+/.test(f))).toBe(false);

    // Exceed threshold (> 3 lines) -> renames into piece and preserves concurrent appends
    writeJsonl(activePath, [
      { file: 'src/A.tsx', serverAt: now - 400, agent: 'claude', tool: 'Edit' },
      { file: 'src/B.tsx', serverAt: now - 300, agent: 'claude', tool: 'Edit' },
      { file: 'src/C.tsx', serverAt: now - 200, agent: 'claude', tool: 'Edit' },
      { file: 'src/D.tsx', serverAt: now - 100, agent: 'claude', tool: 'Edit' }
    ]);
    let appendedDuringTrim = false;
    const trimRead = await readBlinkEditRecords(dir, now - 2000, {
      now: () => now,
      trimLineThreshold: 3,
      renameFn: (from, to) => {
        fs.renameSync(from, to);
        // Simulate concurrent hook append right after atomic rename
        fs.appendFileSync(from, JSON.stringify({ file: 'src/Concurrent.tsx', serverAt: now, agent: 'claude', tool: 'Write' }) + '\n', 'utf8');
        appendedDuringTrim = true;
      }
    });
    expect(appendedDuringTrim).toBe(true);
    expect(trimRead).toMatchObject({ ok: true, trimmedToPiece: true });
    if (trimRead.ok) {
      expect(trimRead.records.map(r => r.file)).toEqual([
        'src/A.tsx',
        'src/B.tsx',
        'src/C.tsx',
        'src/D.tsx',
        'src/Concurrent.tsx'
      ]);
    }
    const pieceFiles = fs.readdirSync(localDir).filter(f => /^edited-files\.\d+-\d+\.jsonl$/.test(f));
    expect(pieceFiles).toHaveLength(1);
    expect(fs.existsSync(activePath)).toBe(true);
  });

  it('retries failed Windows renames (EPERM/EBUSY/EACCES) and fails closed with guardError when retries exhaust', async () => {
    const dir = await makeViteProject();
    const activePath = path.join(dir, '.luci', 'local', EDITED_FILES_FILE);
    const now = 1_700_000_000_000;
    writeJsonl(activePath, [
      { file: 'src/A.tsx', serverAt: now - 100, agent: 'claude', tool: 'Edit' },
      { file: 'src/B.tsx', serverAt: now - 50, agent: 'claude', tool: 'Edit' }
    ]);

    // Succeeds on 3rd attempt after EPERM and EBUSY
    let attempts = 0;
    const recovered = await readBlinkEditRecords(dir, now - 2000, {
      now: () => now,
      trimLineThreshold: 1,
      maxRenameRetries: 3,
      sleepFn: async () => undefined,
      renameFn: (from, to) => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('locked'), { code: 'EPERM' });
        if (attempts === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        fs.renameSync(from, to);
      }
    });
    expect(attempts).toBe(3);
    expect(recovered).toMatchObject({ ok: true, trimmedToPiece: true });

    // Exhausting retries with EACCES fails closed -> guardError -> approved message
    writeJsonl(activePath, [
      { file: 'src/C.tsx', serverAt: now - 20, agent: 'claude', tool: 'Edit' },
      { file: 'src/D.tsx', serverAt: now - 10, agent: 'claude', tool: 'Edit' }
    ]);
    const failed = await evaluateBlinkContext(
      dir,
      { tabId: 't1', baselineAt: now - 500, oldestTabBaselineAt: now - 500, hmrUrls: [], loadedStylesheets: [], ownerFiles: [] },
      {
        now: () => now,
        trimLineThreshold: 1,
        maxRenameRetries: 2,
        sleepFn: async () => undefined,
        renameFn: () => {
          throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        }
      }
    );
    expect(failed.guardError).toBe(true);
    const classified = classifyBlinkCollateral({
      supportedDevServer: true,
      ...blinkContextToClassifyFields(failed),
      before: [],
      after: []
    });
    expect(classified.summaryLine).toBe("Changes not checked: Luci couldn't check your project's files.");
  });

  /** What `.luci/local/blink.json` holds after a page saved this. */
  const saveResult = (dir: string, page: string, at: number, counts: { sideEffects?: number; notChecked?: number } = {}) => {
    writeBlinkSummary(dir, {
      version: 1, updatedAt: new Date(at).toISOString(), pageUrl: `http://localhost:5173${page}`, status: counts.sideEffects ? 'side-effects' : counts.notChecked ? 'not-checked' : 'no-change', summaryLine: null,
      counts: { askedFor: 0, movedAlong: 0, sideEffects: 0, notChecked: 0, ...counts }, findings: [], files: []
    });
    return savedResult(dir);
  };
  const savedResult = (dir: string) => blinkSummarySchema.parse(JSON.parse(fs.readFileSync(path.join(dir, '.luci', 'local', BLINK_SUMMARY_FILE), 'utf8')));

  it('recheck: another page without anything to report never replaces a result that has something, for the same edits', async () => {
    const dir = await makeViteProject();
    const now = Date.now();
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [{ phase: 'post', file: 'src/Card.tsx', serverAt: now - 9_000, agent: 'claude', tool: 'Edit' }]);
    const of = (r: ReturnType<typeof savedResult>) => [new URL(r.pageUrl).pathname, r.counts.sideEffects, r.counts.notChecked];
    expect(of(saveResult(dir, '/other', now - 8_000, { notChecked: 1 }))).toEqual(['/other', 0, 1]);
    expect(of(saveResult(dir, '/cards', now - 7_000, { sideEffects: 2 }))).toEqual(['/cards', 2, 0]);
    expect(of(saveResult(dir, '/other', now - 6_000, { notChecked: 1 }))).toEqual(['/cards', 2, 0]);
    expect(of(saveResult(dir, '/other', now - 5_000))).toEqual(['/cards', 2, 0]);
    // The page itself, or a result after the next edit, does replace it
    expect(of(saveResult(dir, '/cards', now - 4_000))).toEqual(['/cards', 0, 0]);
    saveResult(dir, '/cards', now - 3_500, { sideEffects: 2 });
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [{ phase: 'post', file: 'src/Card.tsx', serverAt: now - 3_000, agent: 'claude', tool: 'Edit' }]);
    expect(of(saveResult(dir, '/other', now - 2_000))).toEqual(['/other', 0, 0]);
  });

  it('wave 3 A11: a saved result with a time in the future, or a preview of another page, doesn\'t keep a new result out', async () => {
    const dir = await makeViteProject();
    const now = Date.now();
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [{ phase: 'post', file: 'src/Card.tsx', serverAt: now - 9_000, agent: 'claude', tool: 'Edit' }]);
    const newResult = () => new URL(saveResult(dir, '/other', now - 1_000).pageUrl).pathname;
    // Both would be kept if they were a finished result from after the edit
    saveResult(dir, '/cards', now - 5_000, { sideEffects: 2 });
    expect(newResult()).toBe('/cards');
    // The clock was set back
    saveResult(dir, '/cards', now + 3_600_000, { sideEffects: 2 });
    expect(newResult()).toBe('/other');
    writeBlinkSummary(dir, { ...saveResult(dir, '/cards', now - 5_000, { sideEffects: 2 }), preview: true });
    expect(savedResult(dir)).toMatchObject({ preview: true, pageUrl: 'http://localhost:5173/cards' });
    expect(newResult()).toBe('/other');
  });

  it('recheck: when the record of an edit goes, an older result stays marked as not covering it', async () => {
    const dir = await makeViteProject();
    const now = Date.now(), editAt = now - PIECE_MAX_AGE_MS - 60_000;
    const piece = path.join(dir, '.luci', 'local', `edited-files.${editAt}-100.jsonl`);
    const trim = async () => {
      writeJsonl(piece, [{ phase: 'post', file: 'src/Card.tsx', serverAt: editAt, agent: 'claude', tool: 'Edit' }]);
      setMtime(piece, editAt);
      await readBlinkEditRecords(dir, now, { now: () => now });
      expect(fs.existsSync(piece)).toBe(false);
      return savedResult(dir).preview;
    };
    saveResult(dir, '/', editAt + 1_000);
    expect(await trim()).toBeUndefined();
    saveResult(dir, '/', editAt - 1_000);
    expect(await trim()).toBe(true);
  });

  it('wave 4 C6: when the record of a command goes, a result from before it stays marked too', async () => {
    const dir = await makeViteProject();
    const now = Date.now(), commandAt = now - PIECE_MAX_AGE_MS - 60_000;
    const piece = path.join(dir, '.luci', 'local', `edited-files.${commandAt}-100.jsonl`);
    for (const [savedAt, marked] of [[commandAt + 1_000, undefined], [commandAt - 1_000, true]] as const) {
      saveResult(dir, '/', savedAt);
      writeJsonl(piece, [{ phase: 'pre', serverAt: commandAt, agent: 'claude', tool: 'Bash' }]);
      setMtime(piece, commandAt);
      await readBlinkEditRecords(dir, now, { now: () => now });
      expect(fs.existsSync(piece)).toBe(false);
      expect(savedResult(dir).preview).toBe(marked);
    }
  });

  it('deletes pieces only when newest record AND mtimeMs > 11 minutes AND older than oldestTabBaselineAt, and never drops newer records in last-50 trim', async () => {
    const dir = await makeViteProject();
    const localDir = path.join(dir, '.luci', 'local');
    const now = 1_700_000_000_000;
    const oldMs = now - PIECE_MAX_AGE_MS - 60_000; // 12 minutes ago
    const recentMs = now - 5 * 60_000; // 5 minutes ago

    // 1. Both record and mtimeMs > 11m, and older than oldestTabBaselineAt -> deleted
    const pDelete = path.join(localDir, `edited-files.${oldMs}-100.jsonl`);
    writeJsonl(pDelete, [{ file: 'src/OldDeleted.tsx', serverAt: oldMs, agent: 'claude', tool: 'Edit' }]);
    setMtime(pDelete, oldMs);

    // 2. Old record, but fresh mtimeMs -> kept
    const pFreshMtime = path.join(localDir, `edited-files.${oldMs}-101.jsonl`);
    writeJsonl(pFreshMtime, [{ file: 'src/FreshMtime.tsx', serverAt: oldMs, agent: 'claude', tool: 'Edit' }]);
    setMtime(pFreshMtime, recentMs);

    // 3. Old mtimeMs, but newest record < 11m -> kept
    const pFreshRec = path.join(localDir, `edited-files.${recentMs}-102.jsonl`);
    writeJsonl(pFreshRec, [{ file: 'src/FreshRec.tsx', serverAt: recentMs, agent: 'claude', tool: 'Edit' }]);
    setMtime(pFreshRec, oldMs);

    // 4. Both > 11m, BUT oldest tab baseline is still older than this record -> kept and returned!
    const pNeededByOldTab = path.join(localDir, `edited-files.${oldMs}-103.jsonl`);
    writeJsonl(pNeededByOldTab, [{ file: 'src/NeededByOldTab.tsx', serverAt: oldMs + 30_000, agent: 'claude', tool: 'Edit' }]);
    setMtime(pNeededByOldTab, oldMs);

    const oldTabNeededRes = await readBlinkEditRecords(dir, oldMs + 5_000, { now: () => now, maxMemoryRecords: 50 });
    expect(fs.existsSync(pDelete)).toBe(false);
    expect(fs.existsSync(pFreshMtime)).toBe(true);
    expect(fs.existsSync(pFreshRec)).toBe(true);
    expect(fs.existsSync(pNeededByOldTab)).toBe(true);
    expect(oldTabNeededRes.ok && oldTabNeededRes.records.some(r => r.file === 'src/NeededByOldTab.tsx')).toBe(true);

    // Once oldestTabBaselineAt moves past pNeededByOldTab (to recentMs), it is deleted
    await readBlinkEditRecords(dir, recentMs, { now: () => now, maxMemoryRecords: 50 });
    expect(fs.existsSync(pNeededByOldTab)).toBe(false);
    expect(fs.existsSync(pFreshMtime)).toBe(true);
    expect(fs.existsSync(pFreshRec)).toBe(true);

    // Now test old-tab protection explicitly
    const pOldTabProtected = path.join(localDir, `edited-files.${oldMs}-104.jsonl`);
    writeJsonl(pOldTabProtected, [{ file: 'src/OldTabProtected.tsx', serverAt: oldMs, agent: 'claude', tool: 'Edit' }]);
    setMtime(pOldTabProtected, oldMs);
    const oldTabRes = await readBlinkEditRecords(dir, oldMs - 60_000, { now: () => now, maxMemoryRecords: 50 });
    expect(fs.existsSync(pOldTabProtected)).toBe(true);
    expect(oldTabRes.ok && oldTabRes.records.some(r => r.file === 'src/OldTabProtected.tsx')).toBe(true);

    // Last-50 rule: 65 records all newer than oldestTabBaselineAt -> NONE are dropped
    const activePath = path.join(localDir, EDITED_FILES_FILE);
    const many = Array.from({ length: 65 }, (_, i) => ({
      file: `src/File${i}.tsx`,
      serverAt: now - 10_000 + i * 100,
      agent: 'claude',
      tool: 'Edit'
    }));
    writeJsonl(activePath, many);
    const keepAllNewRes = await readBlinkEditRecords(dir, now - 10_000, {
      now: () => now,
      trimLineThreshold: 200,
      maxMemoryRecords: 50
    });
    expect(keepAllNewRes.ok).toBe(true);
    if (keepAllNewRes.ok) {
      expect(keepAllNewRes.records.filter(r => r.file!.startsWith('src/File'))).toHaveLength(65);
    }

    // Last-50 rule: 10 records older than oldestTabBaselineAt + 55 newer -> keeps all 55 newer (drops older beyond 50)
    const mixed = [
      ...Array.from({ length: 10 }, (_, i) => ({
        file: `src/TooOld${i}.tsx`,
        serverAt: now - 500_000 + i,
        agent: 'claude',
        tool: 'Edit'
      })),
      ...Array.from({ length: 55 }, (_, i) => ({
        file: `src/Kept${i}.tsx`,
        serverAt: now - 5_000 + i * 10,
        agent: 'claude',
        tool: 'Edit'
      }))
    ];
    // Remove leftover pieces first so count is exact
    for (const f of fs.readdirSync(localDir)) {
      if (/^edited-files\.\d+-\d+/.test(f)) fs.rmSync(path.join(localDir, f), { force: true });
    }
    writeJsonl(activePath, mixed);
    const trimMixed = await readBlinkEditRecords(dir, now - 6_000, {
      now: () => now,
      trimLineThreshold: 200,
      maxMemoryRecords: 50
    });
    expect(trimMixed.ok).toBe(true);
    if (trimMixed.ok) {
      expect(trimMixed.records).toHaveLength(55);
      expect(trimMixed.records.some(r => r.file!.startsWith('src/TooOld'))).toBe(false);
    }
  });

  it('real two-writer race: reader keeps trimming in a loop while blink-hook.mjs processes write and loses no record', async () => {
    const dir = await makeViteProject();
    writeBlinkShim(dir);
    const shim = path.join(dir, BLINK_SHIM_REL);
    const activePath = path.join(dir, '.luci', 'local', EDITED_FILES_FILE);
    const startMs = Date.now();
    const seedCount = 2;
    writeJsonl(
      activePath,
      Array.from({ length: seedCount }, (_, i) => ({
        file: `src/Seed${i}.tsx`,
        serverAt: startMs - 1_000 + i,
        agent: 'claude',
        tool: 'Edit'
      }))
    );

    const spawnHook = (fileName: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [shim, '--agent', 'claude'], {
          cwd: dir,
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true
        });
        child.on('error', reject);
        child.on('close', code => resolve(code ?? -1));
        child.stdin.end(JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: path.join(dir, 'src', fileName) },
          cwd: dir
        }));
      });

    const writerNames = Array.from({ length: 12 }, (_, i) => `Race${i}.tsx`);
    let allWritersDone = false;
    const writersPromise = Promise.all(writerNames.map(spawnHook)).then(codes => {
      allWritersDone = true;
      return codes;
    });

    const MAX_RACE_LOOPS = 500;
    let trimCount = 0;
    let trimAfterFirstRace = 0;
    let sawRaceRecord = false;
    let loopReads = 0;
    while (!allWritersDone || trimAfterFirstRace === 0) {
      if (loopReads >= MAX_RACE_LOOPS) {
        throw new Error(
          `Two-writer race test exceeded ${MAX_RACE_LOOPS} reads without completing (allWritersDone=${allWritersDone}, sawRaceRecord=${sawRaceRecord}, trimCount=${trimCount}, trimAfterFirstRace=${trimAfterFirstRace})`
        );
      }
      const loopRes = await readBlinkEditRecords(dir, startMs - 5_000, {
        trimLineThreshold: 2,
        maxMemoryRecords: 100
      });
      expect(loopRes.ok).toBe(true);
      if (loopRes.ok) {
        if (loopRes.records.some(r => r.file!.startsWith('src/Race'))) {
          sawRaceRecord = true;
        }
        if (loopRes.trimmedToPiece) {
          trimCount += 1;
          if (sawRaceRecord) trimAfterFirstRace += 1;
        }
      }
      loopReads += 1;
      if (allWritersDone && trimAfterFirstRace > 0) break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }

    const codes = await writersPromise;
    expect(codes).toEqual(writerNames.map(() => 0));
    expect(loopReads).toBeGreaterThanOrEqual(1);
    expect(trimCount).toBeGreaterThanOrEqual(1);
    expect(trimAfterFirstRace).toBeGreaterThanOrEqual(1);

    const afterRes = await readBlinkEditRecords(dir, startMs - 5_000, {
      trimLineThreshold: 100,
      maxMemoryRecords: 100
    });
    expect(afterRes.ok).toBe(true);
    if (afterRes.ok) {
      const files = new Set(afterRes.records.map(r => r.file));
      for (let i = 0; i < seedCount; i++) expect(files.has(`src/Seed${i}.tsx`)).toBe(true);
      for (const name of writerNames) expect(files.has(`src/${name}`)).toBe(true);
    }
  });
});

describe('Vite human-edit guard, path matching, and /blink/* bridge endpoints (v0.9 §3.2.2, §3.6 step 4)', () => {
  it('ignores Tailwind HMR index.css with unchanged mtimeMs and flags outside edits when mtimeMs is newer', async () => {
    const dir = await makeViteProject();
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5000;
    const oldTime = baselineAt - 5000;
    const newTime = now - 1000;

    // Set all existing files older than baseline
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css']) {
      setMtime(path.join(dir, rel), oldTime);
    }

    // Tailwind rebuilds index.css in HMR with unchanged mtimeMs, while agent edited Card.tsx
    setMtime(path.join(dir, 'src/Card.tsx'), newTime);
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/Card.tsx', serverAt: newTime, agent: 'claude', tool: 'Edit' }
    ]);

    const hmrRes = await evaluateBlinkContext(dir, {
      tabId: 'tab-1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: ['http://localhost:5173/src/index.css?t=12345', 'http://localhost:5173/src/Card.tsx?t=12345'],
      loadedStylesheets: ['/src/index.css', '/src/Card.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(hmrRes).toEqual({
      editedFiles: ['src/Card.tsx'],
      externalEditedFiles: [],
      sharedFileEdited: null,
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      noRecords: false,
      guardError: false,
      editTrackingActive: true
    });

    // Now a human edits Card.css (loaded stylesheet, imported only by Card.tsx) without an agent edit record -> flagged as external edit, NOT shared
    setMtime(path.join(dir, 'src/Card.css'), newTime);
    const extSheetRes = await evaluateBlinkContext(dir, {
      tabId: 'tab-1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: ['/src/index.css', '/src/Card.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(extSheetRes.externalEditedFiles).toEqual(['src/Card.css']);
    expect(extSheetRes.sharedFileEdited).toBeNull();
    expect(extSheetRes.singleComponentStylesheets).toEqual(['src/Card.css']);
    expect(extSheetRes.guardError).toBe(false);
  });

  it('normalizes e:\\ and E:\\ paths and Vite /@fs/ URLs and rejects traversal, /@fs/<outside>, and ignored dirs case-insensitively', async () => {
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'E:\\blink-app\\src\\Card.tsx')).toBe('src/Card.tsx');
    expect(toProjectRelativeBlinkPath('E:\\blink-app', 'e:\\blink-app\\src\\Card.tsx')).toBe('src/Card.tsx');
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'http://localhost:5173/@fs/E:/blink-app/src/Card.css?t=1')).toBe('src/Card.css');
    expect(toProjectRelativeBlinkPath('E:\\blink-app', '/@fs/e:/blink-app/src/Card.css?direct')).toBe('src/Card.css');
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'E:\\other-app\\src\\Card.tsx')).toBeNull();

    // Path traversal & encoded traversal & outside /@fs/ & Windows short names / streams / trailing dots-spaces & ignored dirs
    for (const root of ['e:\\blink-app', '/srv/blink-app']) {
      expect(toProjectRelativeBlinkPath(root, 'src/../../x')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '/src/..%2f..%2fx')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'http://localhost:5173/src/..%2f..%2fx')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '/@fs/outside/secret.ts')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '.luci/local/edited-files.jsonl')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '.LUCI/hooks/blink-hook.mjs')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'src/Node_Modules/pkg/a.ts')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'LUCI~1/secret.md')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'NODE_M~1/pkg/a.ts')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '.luci::$INDEX_ALLOCATION/secret.md')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'http://localhost:5173/.luci%3A%3A%24INDEX_ALLOCATION/secret.md')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '.luci./secret.md')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, '.luci /secret.md')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'node_modules./pkg/a.ts')).toBeNull();
      expect(toProjectRelativeBlinkPath(root, 'src/Card.tsx:Zone.Identifier')).toBeNull();
    }
    expect(toProjectRelativeBlinkPath('e:\\blink-app', '/@fs/E:/outside/secret.ts')).toBeNull();
    expect(toProjectRelativeBlinkPath('e:\\blink-app', '/@fs/E:/blink-app/LUCI~1/secret.md')).toBeNull();

    // statFn spy proves POST /blink/context never stats outside the project or under .luci/ / node_modules/
    const dir = await makeViteProject({
      '.luci/secret.md': 'secret\n',
      'node_modules/pkg/a.ts': 'export const a = 1;\n'
    });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const fixedBaseline = 1_700_000_000_000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css']) {
      setMtime(path.join(dir, rel), fixedBaseline - 5000);
    }
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/../../outside.ts', serverAt: fixedBaseline + 100, agent: 'claude', tool: 'Edit' },
      { file: '.LUCI/brain.json', serverAt: fixedBaseline + 100, agent: 'claude', tool: 'Edit' },
      { file: 'LUCI~1/secret.md', serverAt: fixedBaseline + 100, agent: 'claude', tool: 'Edit' },
      { file: '.luci::$INDEX_ALLOCATION/secret.md', serverAt: fixedBaseline + 100, agent: 'claude', tool: 'Edit' },
      { file: 'src/Card.tsx', serverAt: fixedBaseline + 200, agent: 'claude', tool: 'Edit' }
    ]);

    const stattedPaths: string[] = [];
    const spyStat = (fullPath: string) => {
      stattedPaths.push(fullPath);
      return fs.statSync(fullPath);
    };

    const bridge = await startBridge({ projectDir: dir, port: 0, blinkOptions: { now: () => fixedBaseline, statFn: spyStat } });
    try {
      const outsideFs = path.join(path.dirname(dir), 'outside-secret.ts').replace(/\\/g, '/');
      const maliciousInputs = [
        'src/../../x',
        '/src/..%2f..%2fx',
        `/@fs/${outsideFs}`,
        '.LUCI/secret.ts',
        'Node_Modules/x.css',
        'LUCI~1/secret.md',
        '.luci::$INDEX_ALLOCATION/secret.md',
        'NODE_M~1/pkg/a.ts',
        '.luci./secret.md',
        '.luci /secret.md'
      ];
      const resolvedRoot = fs.realpathSync(dir).toLowerCase();

      // One request per input proves none of these bypass the guard or reach statFn
      for (const badInput of maliciousInputs) {
        stattedPaths.length = 0;
        const res = await fetch(`${bridge.url}/blink/context`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
          body: JSON.stringify({
            tabId: 'tab-sec',
            baselineAt: fixedBaseline,
            oldestTabBaselineAt: fixedBaseline,
            hmrUrls: [badInput],
            loadedStylesheets: [badInput, '/src/Card.css'],
            ownerFiles: [badInput, '/src/Card.tsx']
          })
        });
        expect(res.status).toBe(200);
        const body = blinkContextPostResponseSchema.parse(await res.json());
        expect(body.editedFiles).toEqual(['src/Card.tsx']);
        expect(body.guardError).toBe(false);

        expect(stattedPaths.length).toBeGreaterThan(0);
        for (const p of stattedPaths) {
          const resolved = fs.realpathSync(p).toLowerCase();
          expect(resolved.startsWith(resolvedRoot + path.sep)).toBe(true);
          expect(resolved).not.toContain(`${path.sep}.luci${path.sep}`);
          expect(resolved).not.toContain(`${path.sep}node_modules${path.sep}`);
          expect(p).not.toContain('~');
          expect(p).not.toContain('$INDEX_ALLOCATION');
        }
      }
    } finally {
      await bridge.close();
    }
  });

  it('skips junctions/symlinks pointing outside the project during both import scan and POST /blink/context', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-outside-'));
    temps.push(outsideDir);
    const outsideTs = path.join(outsideDir, 'outside.ts');
    const outsideCss = path.join(outsideDir, 'outside.css');
    fs.writeFileSync(outsideTs, 'export const secret = 1;\n', 'utf8');
    fs.writeFileSync(outsideCss, '.outside { color: red; }\n', 'utf8');

    const dir = await makeViteProject({
      'src/Card.tsx': "import './Card.css';\nimport './out-link/outside.css';\nexport function Card() { return null; }\n",
      'src/main.tsx': "import './index.css';\nimport './out-link/outside.css';\nimport './Card';\n"
    });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const linkPath = path.join(dir, 'src', 'out-link');
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    const fixedBaseline = 1_700_000_000_000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css']) {
      setMtime(path.join(dir, rel), fixedBaseline - 5000);
    }
    // Outside files are newer than baseline, so if they were stat'ed they would also appear in externalEditedFiles
    setMtime(outsideTs, fixedBaseline + 1000);
    setMtime(outsideCss, fixedBaseline + 1000);

    const stattedPaths: string[] = [];
    const spyStat = (fullPath: string) => {
      stattedPaths.push(fullPath);
      return fs.statSync(fullPath);
    };

    const bridge = await startBridge({ projectDir: dir, port: 0, blinkOptions: { now: () => fixedBaseline, statFn: spyStat } });
    try {
      const res = await fetch(`${bridge.url}/blink/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify({
          tabId: 'tab-junction',
          baselineAt: fixedBaseline,
          oldestTabBaselineAt: fixedBaseline,
          hmrUrls: ['/src/out-link/outside.ts'],
          loadedStylesheets: ['/src/out-link/outside.css', '/src/Card.css'],
          ownerFiles: ['/src/out-link/outside.ts', '/src/Card.tsx']
        })
      });
      expect(res.status).toBe(200);
      const body = blinkContextPostResponseSchema.parse(await res.json());
      expect(body.guardError).toBe(false);
      expect(body.externalEditedFiles).toEqual([]);
      expect(body.sharedFileEdited).toBeNull();
      expect(body.singleComponentStylesheets).toEqual(['src/Card.css']);

      const outsideReal = fs.realpathSync(outsideDir).toLowerCase();
      const projectReal = fs.realpathSync(dir).toLowerCase();
      expect(stattedPaths.length).toBeGreaterThan(0);
      for (const p of stattedPaths) {
        const real = fs.realpathSync(p).toLowerCase();
        expect(real.startsWith(projectReal + path.sep)).toBe(true);
        expect(real.startsWith(outsideReal)).toBe(false);
        expect(p.toLowerCase()).not.toContain('out-link');
      }
    } finally {
      await bridge.close();
    }
  });

  it('stat failure gives guardError, and HMR / owner files with newer mtimeMs and no record land in externalEditedFiles', async () => {
    const dir = await makeViteProject({
      'src/HmrComp.tsx': 'export function HmrComp() { return null; }\n'
    });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css', 'src/HmrComp.tsx']) {
      setMtime(path.join(dir, rel), baselineAt - 5000);
    }

    // statFn throwing on a project file produces guardError: true
    const errRes = await evaluateBlinkContext(
      dir,
      { tabId: 't1', baselineAt, oldestTabBaselineAt: baselineAt, hmrUrls: [], loadedStylesheets: [], ownerFiles: ['/src/Card.tsx'] },
      {
        statFn: (fullPath) => {
          if (fullPath.endsWith('Card.tsx')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fs.statSync(fullPath);
        }
      }
    );
    expect(errRes.guardError).toBe(true);

    // Stat failure on a file the scan doesn't visit (owner, HMR, or loaded-stylesheet file) also gives guardError: true
    for (const unvisitedReq of [
      { hmrUrls: [], loadedStylesheets: [], ownerFiles: ['/src/UnvisitedOwner.tsx'] },
      { hmrUrls: ['http://localhost:5173/src/UnvisitedHmr.tsx'], loadedStylesheets: [], ownerFiles: [] },
      { hmrUrls: [], loadedStylesheets: ['/src/UnvisitedSheet.css'], ownerFiles: [] }
    ]) {
      const unvisitedErrRes = await evaluateBlinkContext(dir, {
        tabId: 't1',
        baselineAt,
        oldestTabBaselineAt: baselineAt,
        ...unvisitedReq
      });
      expect(unvisitedErrRes.guardError).toBe(true);
    }

    // Both an HMR file and an owner file with newer mtimeMs and no edit record land in externalEditedFiles
    setMtime(path.join(dir, 'src/HmrComp.tsx'), now - 1000);
    setMtime(path.join(dir, 'src/Card.tsx'), now - 1000);
    const extRes = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: ['http://localhost:5173/src/HmrComp.tsx?t=123'],
      loadedStylesheets: [],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(extRes.guardError).toBe(false);
    expect(extRes.externalEditedFiles.sort()).toEqual(['src/Card.tsx', 'src/HmrComp.tsx']);
  });

  it('files in ignored folders (lowercase node_modules > 600 and case-insensitive .LUCI) do not count toward the 600-file limit', async () => {
    const extra: Record<string, string> = {};
    for (let i = 0; i < 610; i++) extra[`node_modules/pkg/f${i}.js`] = `export const n${i} = ${i};\n`;
    for (let i = 0; i < 100; i++) extra[`.LUCI/scratch/s${i}.txt`] = `x${i}\n`;
    const dir = await makeViteProject(extra);
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const baselineAt = Date.now() - 2000;

    const res = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: [],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(res.guardError).toBe(false);
  });

  it('decides shared files on the server: Card.css (single component) is not shared, while index.css, main.tsx-imported, and 2-component stylesheets are shared', async () => {
    const dir = await makeViteProject({
      'src/main.tsx': "import './index.css';\nimport './entry-base.css';\nimport './Card';\nimport './Badge';\n",
      'src/entry-base.css': '* { box-sizing: border-box; }\n',
      'src/Card.tsx': "import './Card.css';\nimport './shared-pill.css';\nexport function Card() { return null; }\n",
      'src/Badge.tsx': "import './shared-pill.css';\nexport function Badge() { return null; }\n",
      'src/shared-pill.css': '.pill { border-radius: 4px; }\n'
    });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5000;
    for (const rel of [
      'package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css',
      'src/entry-base.css', 'src/Card.tsx', 'src/Card.css', 'src/Badge.tsx', 'src/shared-pill.css'
    ]) {
      setMtime(path.join(dir, rel), baselineAt - 5000);
    }

    // 1. Card.css imported only by Card.tsx -> NOT shared (and classifier does not re-decide it as shared)
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/Card.css', serverAt: now - 1000, agent: 'claude', tool: 'Edit' }
    ]);
    const cardCssRes = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: ['/src/Card.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(cardCssRes.sharedFileEdited).toBeNull();
    expect(cardCssRes.singleComponentStylesheets).toContain('src/Card.css');
    const cardBefore = makeEl({
      name: 'Card',
      selector: '#card',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      componentStylesheets: ['src/Card.css'],
      styles: { padding: '12px' }
    });
    const cardCssClassified = classifyBlinkCollateral({
      supportedDevServer: true,
      ...blinkContextToClassifyFields(cardCssRes),
      annotatedSelectors: ['#card'],
      annotatedName: 'Card',
      before: [cardBefore],
      after: [{ ...cardBefore, styles: { padding: '16px' } }]
    });
    expect(cardCssClassified.status).toBe('clean');
    expect(cardCssClassified.summaryLine).toBe('Only the changes you asked for.');

    // 2. index.css -> shared
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/index.css', serverAt: now - 900, agent: 'claude', tool: 'Edit' }
    ]);
    const indexRes = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt: now - 1500,
      oldestTabBaselineAt: now - 1500,
      hmrUrls: [],
      loadedStylesheets: ['/src/index.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(indexRes.sharedFileEdited).toBe('src/index.css');
    expect(indexRes.singleComponentStylesheets).not.toContain('src/index.css');

    // 3. entry-base.css imported by main.tsx -> shared
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/entry-base.css', serverAt: now - 800, agent: 'claude', tool: 'Edit' }
    ]);
    const mainSheetRes = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt: now - 1500,
      oldestTabBaselineAt: now - 1500,
      hmrUrls: [],
      loadedStylesheets: ['/src/entry-base.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(mainSheetRes.sharedFileEdited).toBe('src/entry-base.css');
    expect(mainSheetRes.singleComponentStylesheets).not.toContain('src/entry-base.css');

    // 4. shared-pill.css imported by two components -> shared
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      { file: 'src/shared-pill.css', serverAt: now - 700, agent: 'claude', tool: 'Edit' }
    ]);
    const twoCompRes = await evaluateBlinkContext(dir, {
      tabId: 't1',
      baselineAt: now - 1500,
      oldestTabBaselineAt: now - 1500,
      hmrUrls: [],
      loadedStylesheets: ['/src/shared-pill.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(twoCompRes.sharedFileEdited).toBe('src/shared-pill.css');
    expect(twoCompRes.singleComponentStylesheets).not.toContain('src/shared-pill.css');
  });

  it('wave 3 C2: sends in how many places the edited component is used, for its own file and its stylesheet, and only when that is certain', async () => {
    const page = (name: string) => `import { Card } from './Card';\nexport function ${name}() { return <main><Card /></main>; }\n`;
    const files = { 'src/One.tsx': page('One'), 'src/Two.tsx': page('Two'), 'src/Three.tsx': page('Three') };
    const dir = await makeViteProject(files);
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now(), baselineAt = now - 5000;
    const settle = () => {
      for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css', ...Object.keys(files)]) {
        if (fs.existsSync(path.join(dir, rel))) setMtime(path.join(dir, rel), baselineAt - 5000);
      }
    };
    settle();
    const check = (file: string, mode: 'compare' | 'quiet' = 'compare') => {
      writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [{ file, serverAt: now - 1000, agent: 'claude', tool: 'Edit' }]);
      return evaluateBlinkContext(dir, { tabId: 't1', baselineAt, oldestTabBaselineAt: baselineAt, loadedStylesheets: ['/src/Card.css'], ownerFiles: ['/src/Card.tsx'], mode });
    };

    const forSheet = blinkContextPostResponseSchema.parse(await check('src/Card.css'));
    expect(forSheet.sharedComponentCounts).toEqual({ Card: 3 });
    expect(blinkContextToClassifyFields(forSheet).sharedComponentCounts).toEqual({ Card: 3 });
    expect((await check('src/Card.tsx')).sharedComponentCounts).toEqual({ Card: 3 });
    // The check before a quiet refresh compares nothing, and another component's edit doesn't name Card
    expect((await check('src/Card.css', 'quiet')).sharedComponentCounts).toBeUndefined();
    expect((await check('src/One.tsx')).sharedComponentCounts).toBeUndefined();

    fs.rmSync(path.join(dir, 'src/Three.tsx'));
    expect((await check('src/Card.css')).sharedComponentCounts).toEqual({ Card: 2 });
    fs.writeFileSync(path.join(dir, 'src/Two.tsx'), "export const load = () => import('./Card');\n");
    settle();
    expect((await check('src/Card.css')).sharedComponentCounts).toBeUndefined();
  });

  it('GET /blink/context returns supported: false on a non-Vite project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-nonvite-'));
    temps.push(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'next-app',
      scripts: { dev: 'next dev' },
      dependencies: { next: '^15.0.0', react: '^19.0.0', 'react-dom': '^19.0.0' }
    }, null, 2));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const bridge = await startBridge({ projectDir: dir, port: 0 });
    try {
      const res = await fetch(`${bridge.url}/blink/context`);
      expect(res.status).toBe(200);
      const json = blinkContextGetResponseSchema.parse(await res.json());
      expect(json.supported).toBe(false);
    } finally {
      await bridge.close();
    }
  });

  it('returns guardError on > 600 files (MAX_SCAN_FILES) and maps to the approved message', async () => {
    const extra: Record<string, string> = {};
    for (let i = 0; i < 605; i++) extra[`src/f${i}.ts`] = `export const x${i} = ${i};\n`;
    const dir = await makeViteProject(extra);
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const baselineAt = Date.now() - 2000;

    const res = await evaluateBlinkContext(dir, {
      tabId: 'tab-1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: [],
      ownerFiles: []
    });
    expect(res.guardError).toBe(true);
    const classified = classifyBlinkCollateral({
      supportedDevServer: true,
      ...blinkContextToClassifyFields(res),
      before: [],
      after: []
    });
    expect(classified.summaryLine).toBe("Changes not checked: Luci couldn't check your project's files.");
  });

  it('handles no records with hooks installed vs no records + shared file changed', async () => {
    const dir = await makeViteProject({ 'src/tokens.css': ':root { --accent: blue; }\n' });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css', 'src/tokens.css']) {
      setMtime(path.join(dir, rel), baselineAt - 5000);
    }

    // 1. No records arrived -> "Changes not checked: Luci didn't get your agent's edit list."
    const noRec = await evaluateBlinkContext(dir, {
      tabId: 'tab-1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: ['/src/Card.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    expect(noRec).toMatchObject({
      editedFiles: [],
      externalEditedFiles: [],
      sharedFileEdited: null,
      noRecords: true,
      guardError: false,
      editTrackingActive: true
    });
    const noRecClassified = classifyBlinkCollateral({
      supportedDevServer: true,
      ...blinkContextToClassifyFields(noRec),
      before: [],
      after: []
    });
    expect(noRecClassified.summaryLine).toBe("Changes not checked: Luci didn't get your agent's edit list.");

    // 2. No records arrived AND a shared file (tokens.css) changed -> shared-file message wins
    setMtime(path.join(dir, 'src/tokens.css'), now - 1000);
    const sharedNoRec = await evaluateBlinkContext(dir, {
      tabId: 'tab-1',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: ['/src/tokens.css'],
      ownerFiles: ['/src/Card.tsx']
    });
    // A file did change, so the missing edit list is not what gets reported
    expect(sharedNoRec.noRecords).toBe(false);
    expect(sharedNoRec.externalEditedFiles).toEqual(['src/tokens.css']);
    expect(sharedNoRec.sharedFileEdited).toBe('src/tokens.css');

    const cardBefore = makeEl({ name: 'Card', selector: '#card', styles: { color: 'rgb(0, 0, 0)' } });
    const sharedClassified = classifyBlinkCollateral({
      supportedDevServer: true,
      ...blinkContextToClassifyFields(sharedNoRec),
      before: [cardBefore],
      after: [{ ...cardBefore, styles: { color: 'rgb(255, 0, 0)' } }]
    });
    expect(sharedClassified.summaryLine).toBe('Changes not checked: a shared file was edited (src/tokens.css)');
  });

  it('counts a file with only a before-edit record as changed outside the agent, and leaves the next turn\'s records out', async () => {
    const dir = await makeViteProject({ 'src/Next.tsx': 'export const a = 1;\n', 'src/useThing.ts': 'export const b = 1;\n' });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css', 'src/Next.tsx', 'src/useThing.ts']) {
      setMtime(path.join(dir, rel), baselineAt - 5000);
    }
    setMtime(path.join(dir, 'src/Card.tsx'), now - 3000);
    writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
      // Declined edits: the first file was changed by someone else, the second was never created
      { phase: 'pre', file: 'src/Card.tsx', serverAt: now - 4000, session: 's', toolUseId: 'a' },
      { phase: 'pre', file: 'src/Never.tsx', serverAt: now - 3900, session: 's', toolUseId: 'b' },
      { phase: 'stop', serverAt: now - 3000, session: 's' },
      { phase: 'post', file: 'src/Next.tsx', serverAt: now - 100, session: 's', toolUseId: 'c' }
    ]);
    setMtime(path.join(dir, 'src/Next.tsx'), now - 100);
    const req = { tabId: 't', baselineAt, oldestTabBaselineAt: baselineAt, hmrUrls: [], loadedStylesheets: [], ownerFiles: ['/src/Next.tsx'] };

    const closed = await evaluateBlinkContext(dir, { ...req, mode: 'compare', until: now - 2000 });
    expect(closed).toMatchObject({ editedFiles: [], externalEditedFiles: ['src/Card.tsx'], noRecords: false, guardError: false });
    expect(closed.records).toBeUndefined();

    // A loaded module that a person edited is noticed; one that is no file of its own is not an error
    setMtime(path.join(dir, 'src/useThing.ts'), now - 1000);
    const withModules = await evaluateBlinkContext(dir, {
      ...req,
      until: now - 2000,
      loadedModules: ['http://localhost:5173/src/useThing.ts', 'http://localhost:5173/virtual-thing.js']
    });
    expect(withModules.externalEditedFiles.sort()).toEqual(['src/Card.tsx', 'src/useThing.ts']);
    expect(withModules.guardError).toBe(false);

    // Nothing but a declined edit, and no change on disk: Luci never got an edit list
    setMtime(path.join(dir, 'src/Card.tsx'), baselineAt - 5000);
    setMtime(path.join(dir, 'src/useThing.ts'), baselineAt - 5000);
    const declined = await evaluateBlinkContext(dir, { ...req, until: now - 2000 });
    expect(declined).toMatchObject({ editedFiles: [], externalEditedFiles: [], noRecords: true });
  });

  it('answers the poll and the quiet check without renaming files, and re-reads records when they change', async () => {
    const dir = await makeViteProject();
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const activePath = path.join(dir, '.luci', 'local', EDITED_FILES_FILE);
    const now = Date.now();
    expect(readBlinkEditRecordsCached(dir)).toEqual([]);

    // 60 lines is past the trim threshold: only POST /blink/context in compare mode trims
    const old = Array.from({ length: 60 }, (_, i) => ({ file: 'src/Card.tsx', serverAt: now - 20_000 + i }));
    writeJsonl(activePath, old);
    expect(readBlinkEditRecordsCached(dir)).toHaveLength(60);
    expect(readBlinkEditRecordsCached(dir)![0]!.phase).toBe('post');

    fs.appendFileSync(activePath, `${JSON.stringify({ phase: 'stop', serverAt: now - 10, session: 's', stopHookActive: false })}\n{"phase":"pre","file":"src/Ca`);
    expect(readBlinkEditRecordsCached(dir)).toHaveLength(61);
    fs.appendFileSync(activePath, `rd.tsx","serverAt":${now}}\n`);
    expect(readBlinkEditRecordsCached(dir)!.slice(-2)).toEqual([
      { phase: 'stop', serverAt: now - 10, session: 's', stopHookActive: false },
      { phase: 'pre', file: 'src/Card.tsx', serverAt: now }
    ]);

    const bridge = await startBridge({ projectDir: dir, port: 0, blinkOptions: { now: () => now } });
    try {
      const polled = blinkRecordsResponseSchema.parse(await (await fetch(`${bridge.url}/blink/records`)).json());
      expect(polled.serverNow).toBe(now);
      expect(polled.records).toHaveLength(62);

      const quiet = blinkContextPostResponseSchema.parse(await (await fetch(`${bridge.url}/blink/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify({ tabId: 't', baselineAt: now - 100, oldestTabBaselineAt: now - 100, mode: 'quiet' })
      })).json());
      expect(quiet.serverNow).toBe(now);
      expect(quiet.records!.map(r => r.phase)).toEqual(['stop', 'pre']);
      expect(fs.existsSync(activePath)).toBe(true);
      expect(fs.readdirSync(path.dirname(activePath)).filter(f => /^edited-files\.\d/.test(f))).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  it('serves GET /blink/context, POST /blink/context, and POST /blink/summary over localhost bridge and passes editTracking.active + annotatedName to classifier', async () => {
    const dir = await makeViteProject();
    const fixedBaseline = 1_700_000_000_000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css']) {
      setMtime(path.join(dir, rel), fixedBaseline - 5000);
    }

    const bridge = await startBridge({ projectDir: dir, port: 0, blinkOptions: { now: () => fixedBaseline } });
    try {
      // Before hooks are installed: active is false, supported is true
      const getBefore = await fetch(`${bridge.url}/blink/context`);
      expect(getBefore.status).toBe(200);
      const getBeforeJson = blinkContextGetResponseSchema.parse(await getBefore.json());
      expect(getBeforeJson).toEqual({
        serverBaselineAt: fixedBaseline,
        framework: 'react-vite',
        buildSystem: 'vite',
        supported: true,
        editTracking: { active: false, agents: [], turnEnd: false, gateStop: false }
      });

      // Install Claude Code edit-tracking hook -> active becomes true
      installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
      const getAfter = await fetch(`${bridge.url}/blink/context`);
      const getAfterJson = blinkContextGetResponseSchema.parse(await getAfter.json());
      expect(getAfterJson.editTracking).toEqual({ active: true, agents: ['claude'], turnEnd: true, gateStop: false });

      // Record an edit to src/Card.tsx and query POST /blink/context
      writeJsonl(path.join(dir, '.luci', 'local', EDITED_FILES_FILE), [
        { file: 'src/Card.tsx', serverAt: fixedBaseline + 200, agent: 'claude', tool: 'Edit' }
      ]);
      const postRes = await fetch(`${bridge.url}/blink/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify({
          tabId: 'tab-1',
          baselineAt: fixedBaseline,
          oldestTabBaselineAt: fixedBaseline,
          hmrUrls: ['http://localhost:5173/src/Card.tsx?t=9'],
          loadedStylesheets: ['/src/Card.css'],
          ownerFiles: ['/src/Card.tsx']
        })
      });
      expect(postRes.status).toBe(200);
      const postJson = blinkContextPostResponseSchema.parse(await postRes.json());
      expect(postJson).toEqual({
        editedFiles: ['src/Card.tsx'],
        externalEditedFiles: [],
        sharedFileEdited: null,
        singleComponentStylesheets: ['src/Card.css'],
        singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
        noRecords: false,
        guardError: false,
        editTrackingActive: true
      });

      // Feed into classifier with annotatedName required when annotatedSelectors is present
      const cardBefore = makeEl({ name: 'Card', selector: '#card', styles: { color: 'rgb(0, 0, 0)' } });
      const classified = classifyBlinkCollateral({
        supportedDevServer: getAfterJson.supported,
        ...blinkContextToClassifyFields(postJson),
        annotatedSelectors: ['#card'],
        annotatedName: 'Card',
        before: [cardBefore],
        after: [{ ...cardBefore, styles: { color: 'rgb(37, 99, 235)' } }]
      });
      expect(classified.status).toBe('clean');
      expect(classified.summaryLine).toBe('Only the changes you asked for.');

      // POST /blink/summary rejects > 20 findings and writes <= 20 findings to .luci/local/blink.json
      const tooMany = Array.from({ length: 21 }, (_, i) => ({
        bucket: 'asked-for' as const,
        name: `Item ${i}`,
        selector: `#i-${i}`,
        sourceFile: 'src/Card.tsx',
        reason: 'Asked for',
        insideCount: 0
      }));
      const badSummary = await fetch(`${bridge.url}/blink/summary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify({
          version: 1,
          updatedAt: '2026-12-04T12:00:00.000Z',
          pageUrl: 'http://localhost:5173/',
          status: 'clean',
          summaryLine: 'Only the changes you asked for.',
          counts: { askedFor: 21, movedAlong: 0, sideEffects: 0, notChecked: 0 },
          findings: tooMany
        })
      });
      expect(badSummary.status).toBe(400);

      const summaryPayload = {
        version: 1 as const,
        updatedAt: '2026-12-04T12:00:00.000Z',
        pageUrl: 'http://localhost:5173/',
        status: 'clean' as const,
        summaryLine: 'Only the changes you asked for.',
        counts: { askedFor: 1, movedAlong: 0, sideEffects: 0, notChecked: 0 },
        findings: [{
          bucket: 'asked-for' as const,
          name: 'Card',
          selector: '#card',
          sourceFile: 'src/Card.tsx',
          reason: 'Asked for',
          insideCount: 0
        }]
      };
      const okSummary = await fetch(`${bridge.url}/blink/summary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify(summaryPayload)
      });
      expect(okSummary.status).toBe(200);
      const savedRaw = fs.readFileSync(path.join(dir, '.luci', 'local', BLINK_SUMMARY_FILE), 'utf8');
      expect(blinkSummarySchema.parse(JSON.parse(savedRaw))).toEqual(summaryPayload);

      // Nullable summaryLine (no summary line) is accepted by /blink/summary and blink.json, while empty string is rejected
      const emptyLineRes = await fetch(`${bridge.url}/blink/summary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify({ ...summaryPayload, status: 'not-checked', summaryLine: '' })
      });
      expect(emptyLineRes.status).toBe(400);

      const nullLinePayload = { ...summaryPayload, status: 'not-checked' as const, summaryLine: null };
      const nullLineRes = await fetch(`${bridge.url}/blink/summary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify(nullLinePayload)
      });
      expect(nullLineRes.status).toBe(200);
      const savedNullRaw = fs.readFileSync(path.join(dir, '.luci', 'local', BLINK_SUMMARY_FILE), 'utf8');
      expect(blinkSummarySchema.parse(JSON.parse(savedNullRaw))).toEqual(nullLinePayload);
    } finally {
      await bridge.close();
    }
  });

  it('re-test R-7b: POST /blink/summary keeps leftOut and the findings order in blink.json when findings are capped', async () => {
    const dir = await makeViteProject();
    const bridge = await startBridge({ projectDir: dir, port: 0 });
    try {
      const finding = (bucket: 'not-checked' | 'asked-for' | 'moved-along', i: number) => ({
        bucket,
        name: `Item ${i}`,
        selector: `#${bucket}-${i}`,
        sourceFile: bucket === 'asked-for' ? 'src/Card.tsx' : null,
        ...(bucket === 'moved-along' ? {} : { editedFile: 'src/Card.css' }),
        reason: bucket === 'asked-for' ? 'Asked for' : 'Moved because Card changed (down).',
        insideCount: 0
      });
      const cappedPayload = {
        version: 1 as const,
        updatedAt: '2026-12-10T12:00:00.000Z',
        pageUrl: 'http://localhost:5173/',
        status: 'not-checked' as const,
        summaryLine: null,
        counts: { askedFor: 4, movedAlong: 26, sideEffects: 0, notChecked: 4 },
        findings: [
          ...[0, 1, 2, 3].map(i => finding('not-checked', i)),
          ...[0, 1, 2, 3].map(i => finding('asked-for', i)),
          ...Array.from({ length: 12 }, (_, i) => finding('moved-along', i))
        ],
        files: [{ file: 'src/Card.css', askedFor: 4, movedAlong: 0, sideEffects: 0, notChecked: 4 }],
        leftOut: { notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 14 }
      };
      const res = await fetch(`${bridge.url}/blink/summary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BRIDGE_HEADER]: '1' },
        body: JSON.stringify(cappedPayload)
      });
      expect(res.status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(path.join(dir, '.luci', 'local', BLINK_SUMMARY_FILE), 'utf8'));
      expect(saved.leftOut).toEqual({ notChecked: 0, sideEffects: 0, askedFor: 0, movedAlong: 14 });
      expect(saved.counts).toEqual({ askedFor: 4, movedAlong: 26, sideEffects: 0, notChecked: 4 });
      expect(saved.findings.map((f: { selector: string }) => f.selector)).toEqual(cappedPayload.findings.map(f => f.selector));
      expect(blinkSummarySchema.parse(saved)).toEqual(cappedPayload);
    } finally {
      await bridge.close();
    }
  });

  it('B7: attributes external edits to a command only when mtimeMs is after a shell PreToolUse with no same-session Stop in between, and keeps shell records from crowding the 100-record poll', async () => {
    const dir = await makeViteProject({
      'src/Sidebar.tsx': "import './Sidebar.css';\nexport function Sidebar() { return null; }\n",
      'src/Sidebar.css': '.sidebar { padding: 8px; }\n'
    });
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const now = Date.now();
    const baselineAt = now - 5_000;
    for (const rel of ['package.json', 'vite.config.ts', 'index.html', 'src/main.tsx', 'src/index.css', 'src/Card.tsx', 'src/Card.css', 'src/Sidebar.tsx', 'src/Sidebar.css']) {
      setMtime(path.join(dir, rel), baselineAt - 5_000);
    }

    const activePath = path.join(dir, '.luci', 'local', EDITED_FILES_FILE);
    const req = {
      tabId: 'tab-cmd',
      baselineAt,
      oldestTabBaselineAt: baselineAt,
      hmrUrls: [],
      loadedStylesheets: ['/src/Sidebar.css'],
      ownerFiles: ['/src/Sidebar.tsx']
    };

    // 1. PowerShell pre (t=1000 relative) -> Sidebar.css mtimeMs=1050 -> Stop (t=1100) => commandEditedFiles: ['src/Sidebar.css']
    const t0 = now - 4_000;
    writeJsonl(activePath, [
      { phase: 'pre', serverAt: t0, agent: 'claude', tool: 'PowerShell', session: 's1' },
      { phase: 'stop', serverAt: t0 + 100, agent: 'claude', session: 's1' }
    ]);
    setMtime(path.join(dir, 'src/Sidebar.css'), t0 + 50);
    const cmdRes = await evaluateBlinkContext(dir, req);
    expect(cmdRes.externalEditedFiles).toEqual(['src/Sidebar.css']);
    expect(cmdRes.commandEditedFiles).toEqual(['src/Sidebar.css']);

    // 2. Hand save after Stop (mtimeMs=1200 > stop t=1100) => commandEditedFiles omitted, externalEditedFiles: ['src/Sidebar.css']
    setMtime(path.join(dir, 'src/Sidebar.css'), t0 + 200);
    const afterStopRes = await evaluateBlinkContext(dir, req);
    expect(afterStopRes.externalEditedFiles).toEqual(['src/Sidebar.css']);
    expect(afterStopRes.commandEditedFiles).toBeUndefined();

    // 3. Stop from a different session does not close s1's shell record
    writeJsonl(activePath, [
      { phase: 'pre', serverAt: t0, agent: 'claude', tool: 'PowerShell', session: 's1' },
      { phase: 'stop', serverAt: t0 + 100, agent: 'claude', session: 's2' }
    ]);
    const otherSessionRes = await evaluateBlinkContext(dir, req);
    expect(otherSessionRes.commandEditedFiles).toEqual(['src/Sidebar.css']);

    // 4. 150 shell records do not push earlier Edit pre/post records out of getBlinkRecords()'s 100-record poll
    const manyRecords: Record<string, unknown>[] = [];
    for (let i = 0; i < 10; i++) {
      manyRecords.push({ phase: 'pre', file: `src/Edit${i}.tsx`, serverAt: t0 + i * 2, agent: 'claude', tool: 'Edit', toolUseId: `e${i}`, session: 's1' });
      manyRecords.push({ phase: 'post', file: `src/Edit${i}.tsx`, serverAt: t0 + i * 2 + 1, agent: 'claude', tool: 'Edit', toolUseId: `e${i}`, session: 's1' });
    }
    for (let i = 0; i < 150; i++) {
      manyRecords.push({ phase: 'pre', serverAt: t0 + 100 + i, agent: 'claude', tool: 'PowerShell', session: 's1' });
    }
    writeJsonl(activePath, manyRecords);
    const polled = getBlinkRecords(dir, () => now);
    const editFilesInPoll = polled.records.filter(r => r.file).map(r => r.file);
    expect(editFilesInPoll).toHaveLength(20);
    expect(polled.records.filter(r => !r.file && r.tool === 'PowerShell')).toHaveLength(1);
    expect(polled.records.at(-1)?.serverAt).toBe(t0 + 249);

    // 5. Two commands (first edits Sidebar.css, second runs after, then Stop) still attributes to command
    writeJsonl(activePath, [
      { phase: 'pre', serverAt: t0, agent: 'claude', tool: 'PowerShell', session: 's1' },
      { phase: 'pre', serverAt: t0 + 80, agent: 'claude', tool: 'Bash', session: 's1' },
      { phase: 'stop', serverAt: t0 + 100, agent: 'claude', session: 's1' }
    ]);
    setMtime(path.join(dir, 'src/Sidebar.css'), t0 + 50);
    const twoCmdRes = await evaluateBlinkContext(dir, req);
    expect(twoCmdRes.externalEditedFiles).toEqual(['src/Sidebar.css']);
    expect(twoCmdRes.commandEditedFiles).toEqual(['src/Sidebar.css']);

    // 6. Equal times: shell record at exact mtimeMs counts as a command; Stop at exact mtimeMs counts as outside agent
    // A whole second: some Node versions store other file times a fraction of a millisecond early
    const equalAt = Math.floor(t0 / 1000) * 1000 + 1000;
    writeJsonl(activePath, [
      { phase: 'pre', serverAt: equalAt, agent: 'claude', tool: 'PowerShell', session: 's1' },
      { phase: 'stop', serverAt: equalAt + 50, agent: 'claude', session: 's1' }
    ]);
    setMtime(path.join(dir, 'src/Sidebar.css'), equalAt);
    const equalShellRes = await evaluateBlinkContext(dir, req);
    expect(equalShellRes.commandEditedFiles).toEqual(['src/Sidebar.css']);

    writeJsonl(activePath, [
      { phase: 'pre', serverAt: equalAt - 50, agent: 'claude', tool: 'PowerShell', session: 's1' },
      { phase: 'stop', serverAt: equalAt, agent: 'claude', session: 's1' }
    ]);
    setMtime(path.join(dir, 'src/Sidebar.css'), equalAt);
    const equalStopRes = await evaluateBlinkContext(dir, req);
    expect(equalStopRes.externalEditedFiles).toEqual(['src/Sidebar.css']);
    expect(equalStopRes.commandEditedFiles).toBeUndefined();
  });
});
