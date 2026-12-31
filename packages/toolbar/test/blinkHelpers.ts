/// <reference lib="dom" />
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { BLINK_SHIM_REL, DesignStore, SpecStore, initProject, installAgentHooks } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { type BlinkSummary } from '@luci-dev/format/capture';
import { startBridge, type Bridge } from '../../cli/test/bridge.js';
import { waitForLuciServer } from './helpers.js';
import { clickBlink } from './blinkPanel.js';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const CLAUDE_PAYLOAD_FIXTURES = path.join(REPO_ROOT, 'packages', 'brain', 'test', 'fixtures', 'claude-code-payloads');
export const TOOLBAR_FIXTURES = path.join(REPO_ROOT, 'packages', 'toolbar', 'test', 'fixtures');
export const DEFAULT_BLINK_SESSION = 'blink-session';

export interface CompareEvent {
  editedFiles: string[];
  externalEditedFiles: string[];
  sharedFileEdited: string | null;
  noRecords: boolean;
  guardError: boolean;
}

export async function buildToolbarBundle(): Promise<string> {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    logLevel: 'silent'
  });
  return built.outputFiles[0]!.text;
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export function copyDirWithMtime(srcDir: string, destDir: string, mtime: Date): void {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      copyDirWithMtime(src, dest, mtime);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      fs.utimesSync(dest, mtime, mtime);
    }
  }
}

export function runBlinkHook(
  dir: string,
  fixture: string,
  phaseArgs: string[],
  session: string,
  change: (payload: Record<string, unknown>) => void
): void {
  const payload = JSON.parse(fs.readFileSync(path.join(CLAUDE_PAYLOAD_FIXTURES, fixture), 'utf8')) as Record<string, unknown>;
  payload['cwd'] = dir;
  payload['session_id'] = session;
  change(payload);
  const run = spawnSync(process.execPath, [path.join(dir, BLINK_SHIM_REL), '--agent', 'claude', ...phaseArgs], {
    cwd: dir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true
  });
  expect(run.status).toBe(0);
}

export async function spawnBlinkHook(
  dir: string,
  fixture: string,
  phaseArgs: string[],
  session: string,
  change: (payload: Record<string, unknown>) => void
): Promise<void> {
  const payload = JSON.parse(fs.readFileSync(path.join(CLAUDE_PAYLOAD_FIXTURES, fixture), 'utf8')) as Record<string, unknown>;
  payload['cwd'] = dir;
  payload['session_id'] = session;
  change(payload);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, BLINK_SHIM_REL), '--agent', 'claude', ...phaseArgs], {
      cwd: dir,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`blink-hook exited with code ${code}: ${stderr}`));
    });
    child.stdin!.end(JSON.stringify(payload));
  });
}

export interface OpenFixtureOptions {
  browser: Browser;
  bundle: string;
  cleanups: (() => Promise<void> | void)[];
  fixture?: 'react-vite' | 'unsupported-nextjs' | 'unsupported-remix' | 'unsupported-vitest';
  files?: Record<string, string>;
  /** Change a fixture file before the app opens, so it is no edit from outside the agent, which Luci reports 3 seconds later. */
  startWith?: { file: string; from: string; to: string };
  query?: string;
  hash?: string;
  viewport?: { width: number; height: number };
  reducedMotion?: 'reduce' | 'no-preference';
  installHooks?: boolean;
  startServer?: boolean;
  /** Override Vite page HTML for server/page mismatch tests (e.g. stripping Vite script). */
  mismatchHtml?: string;
  /** Local packages placed under temp `node_modules/<name>/...` alongside repo deps. */
  localNodePackages?: Record<string, Record<string, string>>;
  /** Extra files created in project root (e.g. >600 files for guard limit test). */
  extraFiles?: number;
  /** Pre-seed a clean On spec component verdict so the pill is visible before any Blink finding. */
  withSpecRule?: boolean;
  settleTimeoutMs?: number;
  session?: string;
  beforeGoto?: (page: Page) => Promise<void> | void;
}

export async function openFixtureApp(opts: OpenFixtureOptions) {
  const session = opts.session ?? DEFAULT_BLINK_SESSION;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-test-')));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-cache-'));
  const modules = path.join(dir, 'node_modules');
  const linkedSubs: string[] = [];

  opts.cleanups.push(() => {
    for (const sub of linkedSubs) {
      if (fs.existsSync(sub)) fs.unlinkSync(sub);
    }
    if (fs.existsSync(modules)) {
      const st = fs.lstatSync(modules);
      if (st.isSymbolicLink()) fs.unlinkSync(modules);
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(cache, { recursive: true, force: true, maxRetries: 5 });
  });

  const past = new Date(Date.now() - 60_000);
  if (opts.files) {
    for (const [rel, content] of Object.entries(opts.files)) {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      fs.utimesSync(file, past, past);
    }
  } else {
    const srcFixture = path.join(TOOLBAR_FIXTURES, opts.fixture ?? 'react-vite');
    copyDirWithMtime(srcFixture, dir, past);
  }
  if (opts.startWith) {
    const file = path.join(dir, opts.startWith.file);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(opts.startWith.from);
    fs.writeFileSync(file, text.replace(opts.startWith.from, opts.startWith.to), 'utf8');
    fs.utimesSync(file, past, past);
  }

  if (opts.extraFiles && opts.extraFiles > 0) {
    const extraDir = path.join(dir, 'src', 'extra');
    fs.mkdirSync(extraDir, { recursive: true });
    for (let i = 0; i < opts.extraFiles; i++) {
      const f = path.join(extraDir, `f-${i}.txt`);
      fs.writeFileSync(f, `${i}\n`, 'utf8');
      fs.utimesSync(f, past, past);
    }
  }

  const rootModules = path.join(REPO_ROOT, 'node_modules');
  if (opts.localNodePackages) {
    fs.mkdirSync(modules, { recursive: true });
    for (const name of ['react', 'react-dom', '.pnpm', 'vite', '@vitejs']) {
      const src = path.join(rootModules, name);
      const dst = path.join(modules, name);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.symlinkSync(src, dst, 'junction');
        linkedSubs.push(dst);
      }
    }
    for (const [pkgName, pkgFiles] of Object.entries(opts.localNodePackages)) {
      for (const [rel, content] of Object.entries(pkgFiles)) {
        const f = path.join(modules, pkgName, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, content, 'utf8');
        fs.utimesSync(f, past, past);
      }
    }
  } else {
    fs.symlinkSync(rootModules, modules, 'junction');
  }

  await initProject(dir, { registry: new SkillRegistry() });
  if (opts.installHooks !== false) {
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
  }
  if (opts.withSpecRule) {
    const ruleFile = 'localhost.component.studio-header.design.md';
    new DesignStore(dir).save(ruleFile, [
      '---',
      'name: studio-header',
      'scope: component',
      'type: heading',
      'source: http://localhost',
      'selector: h1, h2',
      'captured: 2026-12-06',
      'method: measured',
      '---',
      '',
      '## Tokens',
      'None.',
      '',
      '## Anatomy',
      '- heading — h1, h2: font-size 20px',
      '',
      '## States',
      'None.',
      '',
      '## Motion',
      'None.',
      ''
    ].join('\n'));
    new SpecStore(dir).saveVerdicts({
      components: [{
        id: 'spec-item::/',
        name: 'studio-header',
        selector: 'h1',
        page: '/',
        ruleFile: `.luci/design/${ruleFile}`,
        state: 'on-spec',
        checkedAt: '2026-12-06T00:00:00.000Z',
        widthsChecked: [1280],
        matches: 1,
        differences: [],
        fixRounds: 0,
        needsHuman: false
      }]
    });
  }

  const fixtureKind = opts.fixture ?? 'react-vite';
  let appUrl: string;
  if (fixtureKind === 'react-vite' && !opts.mismatchHtml) {
    const vitePort = await freePort();
    const exclude = opts.localNodePackages ? Object.keys(opts.localNodePackages) : [];
    const vite: ViteDevServer = await createServer({
      root: dir,
      configFile: false,
      cacheDir: cache,
      logLevel: 'silent',
      plugins: [react()],
      optimizeDeps: {
        include: ['react', 'react-dom/client', 'react/jsx-dev-runtime'],
        ...(exclude.length > 0 ? { exclude } : {})
      },
      server: { host: '127.0.0.1', port: vitePort, strictPort: true, fs: { allow: [dir, REPO_ROOT] } }
    });
    await vite.listen();
    opts.cleanups.push(() => vite.close());
    appUrl = `http://127.0.0.1:${vitePort}`;
  } else {
    const port = await freePort();
    const server = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      if (urlPath === '/' || urlPath === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const htmlPath = fs.existsSync(path.join(dir, 'index.html'))
          ? path.join(dir, 'index.html')
          : path.join(dir, 'preview.html');
        res.end(opts.mismatchHtml ?? fs.readFileSync(htmlPath, 'utf8'));
        return;
      }
      if (urlPath.endsWith('.hot-update.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (urlPath.endsWith('.css')) {
        const cssFile = path.join(dir, urlPath.slice(1));
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end(fs.existsSync(cssFile) ? fs.readFileSync(cssFile, 'utf8') : 'body { margin: 0; }');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    opts.cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    appUrl = `http://127.0.0.1:${port}`;
  }

  let bridge: Bridge | null = null;
  let bridgeUrl: string;
  if (opts.startServer === false) {
    const deadPort = await freePort();
    bridgeUrl = `http://127.0.0.1:${deadPort}`;
  } else {
    bridge = await startBridge({ projectDir: dir, port: 0 });
    opts.cleanups.push(() => bridge?.close());
    await waitForLuciServer(bridge.url);
    bridgeUrl = bridge.url;
  }

  const ctx: BrowserContext = await opts.browser.newContext({
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    ...(opts.reducedMotion ? { reducedMotion: opts.reducedMotion } : {})
  });
  opts.cleanups.push(() => ctx.close());
  await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridgeUrl)};\n${opts.bundle}` });

  const page: Page = await ctx.newPage();
  page.setDefaultNavigationTimeout(30_000);

  const compares: CompareEvent[] = [];
  const summaries: BlinkSummary[] = [];
  const logs: string[] = [];
  page.on('console', msg => {
    if (msg.text().startsWith('Luci Blink:')) logs.push(msg.text());
  });
  page.on('response', res => {
    const req = res.request();
    if (req.method() !== 'POST') return;
    if (res.url().endsWith('/blink/context')) {
      const body = req.postDataJSON() as { mode?: string } | null;
      if (body?.mode !== 'compare') return;
      void res.json().then(json => compares.push(json as CompareEvent)).catch(() => {});
    } else if (res.url().endsWith('/blink/summary') && res.status() >= 200 && res.status() < 300) {
      const payload = req.postDataJSON() as BlinkSummary | null;
      void res.json().then(() => { if (payload) summaries.push(payload); }).catch(() => {});
    }
  });

  const settled = async (targetPage: Page = page) => {
    await targetPage.locator('[data-action="annotate"]').waitFor({ timeout: 30_000 });
    if (opts.withSpecRule) {
      // The rule is for h1 and h2: once an app without one has rendered, its saved result goes and none comes
      await targetPage.waitForFunction(() => {
        const live = document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('[data-part="pill-live"]');
        if (!live) return false;
        return /[^…]$/.test((live.textContent ?? '').trim()) || Boolean(document.querySelector('#root > *') && !document.querySelector('h1, h2'));
      }, null, { timeout: 30_000 });
    }
    if (opts.startServer !== false && fixtureKind === 'react-vite' && !opts.mismatchHtml) {
      await targetPage.waitForFunction(
        () => sessionStorage.getItem('luci.blink.rollingBaseline') !== null,
        null,
        { timeout: opts.settleTimeoutMs ?? 30_000 }
      );
      await targetPage.waitForTimeout(250);
    } else {
      await targetPage.waitForTimeout(250);
    }
  };

  if (opts.beforeGoto) {
    await opts.beforeGoto(page);
  }
  const targetUrl = `${appUrl}/${opts.query ?? ''}${opts.hash ?? ''}`;
  await page.goto(targetUrl);
  await settled();

  const toolHook = (fixture: string, phaseArgs: string[], rel: string, toolUseId?: string) =>
    runBlinkHook(dir, fixture, phaseArgs, session, payload => {
      payload['tool_use_id'] = toolUseId ?? `toolu_${rel}`;
      (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(dir, rel);
    });

  const blinkJson = path.join(dir, '.luci', 'local', 'blink.json');

  const annotate = async (selector: string, comment: string, targetPage: Page = page) => {
    if ((await targetPage.locator('[data-action="annotate"]').getAttribute('aria-pressed')) !== 'true') {
      await targetPage.click('[data-action="annotate"]');
    }
    await targetPage.click(selector, { force: true });
    await targetPage.fill('[data-part="comment"]', comment);
    await targetPage.click('[data-action="save-note"]');
    await targetPage.locator('[data-part="note-form"]').waitFor({ state: 'detached' });
    if ((await targetPage.locator('[data-action="annotate"]').getAttribute('aria-pressed')) === 'true') {
      await targetPage.click('[data-action="annotate"]');
    }
  };

  const openChangesTab = async (targetPage: Page = page) => {
    const panel = targetPage.locator('[data-part="on-spec-panel"]');
    if ((await panel.count()) === 0) {
      await clickBlink(targetPage);
      await panel.waitFor({ timeout: 10_000 });
    }
    const changesTab = targetPage.locator('[data-tab="changes"]');
    if ((await changesTab.count()) > 0 && (await changesTab.getAttribute('aria-selected')) !== 'true') {
      await changesTab.click();
    }
    return targetPage.locator('[data-part="changes-panel"]');
  };

  return {
    dir,
    appUrl,
    bridgeUrl,
    ctx,
    page,
    compares,
    summaries,
    logs,
    settled,
    annotate,
    openChangesTab,
    before: (rel: string, toolUseId?: string) => toolHook('pre-tool-use-edit.json', ['--phase', 'pre'], rel, toolUseId),
    save: (rel: string, from: string, to: string) => {
      const file = path.join(dir, rel);
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain(from);
      fs.writeFileSync(file, text.replace(from, to), 'utf8');
    },
    write: (rel: string, content: string) => {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    },
    after: (rel: string, toolUseId?: string) => toolHook('post-tool-use-edit.json', [], rel, toolUseId),
    stop: (customSession?: string) => runBlinkHook(dir, 'stop.json', ['--phase', 'stop'], customSession ?? session, () => {}),
    summary: (): BlinkSummary | null => (fs.existsSync(blinkJson)
      ? JSON.parse(fs.readFileSync(blinkJson, 'utf8')) as BlinkSummary
      : null),
    restartServe: async () => {
      const port = Number(new URL(bridgeUrl).port);
      await bridge?.close();
      bridge = await startBridge({ projectDir: dir, port });
      await waitForLuciServer(bridge.url);
    },
    stopServe: async () => {
      await bridge?.close();
      bridge = null;
    }
  };
}

export const styleOf = (page: Page, selector: string, prop: string) =>
  page.evaluate(([s, p]) => getComputedStyle(document.querySelector(s!)!).getPropertyValue(p!), [selector, prop]);

export const textOf = (page: Page, selector: string) => page.locator(selector).textContent();

export const findingsText = (summary: BlinkSummary) => summary.findings.map(f => JSON.stringify(f)).join('\n');

export async function runAgentTurn(
  app: Awaited<ReturnType<typeof openFixtureApp>>,
  edits: Array<{ file: string; apply: () => void | Promise<void> }>,
  opts: { keepEarlierResult?: boolean; beforeStop?: () => Promise<void> } = {}
): Promise<void> {
  const prevCompares = app.compares.length;
  const prevSummaries = app.summaries.length;
  for (let i = 0; i < edits.length; i++) {
    app.before(edits[i]!.file, `toolu_${prevCompares}_${i}`);
  }
  for (const edit of edits) {
    await edit.apply();
  }
  for (let i = 0; i < edits.length; i++) {
    app.after(edits[i]!.file, `toolu_${prevCompares}_${i}`);
  }
  await opts.beforeStop?.();
  app.stop();
  await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prevCompares + 1);
  if (!opts.keepEarlierResult) {
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(prevSummaries + 1);
  }
}
