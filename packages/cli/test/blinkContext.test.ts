import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, installAgentHooks } from '@luci-dev/brain';
import {
  blinkContextGetResponseSchema,
  blinkContextPostResponseSchema,
  blinkContextToClassifyFields,
  blinkSummarySchema,
  classifyBlinkCollateral,
  type BlinkElementState
} from '@luci-dev/format/capture';
import { SkillRegistry } from '@luci-dev/skills';
import { BRIDGE_HEADER, startBridge } from '../src/serve/bridge.js';
import {
  BLINK_SUMMARY_FILE,
  EDITED_FILES_FILE,
  PIECE_MAX_AGE_MS,
  evaluateBlinkContext,
  readBlinkEditRecords,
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

    // 4. Both > 11m, BUT oldest tab baseline is 15 minutes ago (record is newer than oldestTabBaselineAt) -> kept!
    const pNeededByOldTab = path.join(localDir, `edited-files.${oldMs}-103.jsonl`);
    writeJsonl(pNeededByOldTab, [{ file: 'src/NeededByOldTab.tsx', serverAt: oldMs + 30_000, agent: 'claude', tool: 'Edit' }]);
    setMtime(pNeededByOldTab, oldMs);

    // First test with oldestTabBaselineAt = recentMs (so pDelete deletes, pNeededByOldTab is older than recentMs too if tested separately)
    await readBlinkEditRecords(dir, recentMs, { now: () => now, maxMemoryRecords: 50 });
    expect(fs.existsSync(pDelete)).toBe(false);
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
      expect(keepAllNewRes.records.filter(r => r.file.startsWith('src/File'))).toHaveLength(65);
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
      expect(trimMixed.records.some(r => r.file.startsWith('src/TooOld'))).toBe(false);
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
      noRecords: false,
      guardError: false,
      editTrackingActive: true
    });

    // Now a human edits Card.css (loaded stylesheet) without an agent edit record -> flagged as external edit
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
    expect(extSheetRes.guardError).toBe(false);
  });

  it('normalizes e:\\ and E:\\ paths and Vite /@fs/ URLs to the exact same project-relative key', () => {
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'E:\\blink-app\\src\\Card.tsx')).toBe('src/Card.tsx');
    expect(toProjectRelativeBlinkPath('E:\\blink-app', 'e:\\blink-app\\src\\Card.tsx')).toBe('src/Card.tsx');
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'http://localhost:5173/@fs/E:/blink-app/src/Card.css?t=1')).toBe('src/Card.css');
    expect(toProjectRelativeBlinkPath('E:\\blink-app', '/@fs/e:/blink-app/src/Card.css?direct')).toBe('src/Card.css');
    expect(toProjectRelativeBlinkPath('e:\\blink-app', 'E:\\other-app\\src\\Card.tsx')).toBeNull();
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
    expect(sharedNoRec.noRecords).toBe(true);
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
        editTracking: { active: false, agents: [] }
      });

      // Install Claude Code edit-tracking hook -> active becomes true
      installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
      const getAfter = await fetch(`${bridge.url}/blink/context`);
      const getAfterJson = blinkContextGetResponseSchema.parse(await getAfter.json());
      expect(getAfterJson.editTracking).toEqual({ active: true, agents: ['claude'] });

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
    } finally {
      await bridge.close();
    }
  });
});
