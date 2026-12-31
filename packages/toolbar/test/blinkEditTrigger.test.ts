/// <reference lib="dom" />
/**
 * Blink compares when the agent's turn ends: a real Vite dev server with React Fast Refresh, a real
 * `luci serve` bridge, and the installed hook script fed with payloads captured from Claude Code.
 * An agent's edit is: the before-edit hook, the file saved, the after-edit hook, then Stop.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser, BrowserContext, Page } from 'playwright';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { BLINK_SHIM_REL, SpecStore, initProject, installAgentHooks } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { BLINK_TEXT, type BlinkSummary } from '@luci-dev/format/capture';
import { handleTool } from '../../mcp/src/tools.js';
import { startBridge, type Bridge } from '../../cli/test/bridge.js';
import { captureBundle, launch } from '../../capture/test/browser.js';
import { waitForLuciServer } from './helpers.js';
import { clickBlink } from './blinkPanel.js';
import { openGalleryTab, openOnSpecGallery } from './onSpecGallery.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURES = path.join(ROOT, 'packages', 'brain', 'test', 'fixtures', 'claude-code-payloads');
const SESSION = 'blink-session';

const APP_FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'blink-app',
    type: 'module',
    dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
    devDependencies: { vite: '8.3.8' }
  }),
  'vite.config.js': 'export default {};\n',
  'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Blink app</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
  'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
  'src/App.jsx': [
    "import { lazy, Suspense, useState } from 'react';",
    "import Badge from './Badge.jsx';",
    "import Card from './Card.jsx';",
    "import Clock from './Clock.jsx';",
    "import Menu from './Menu.jsx';",
    "const Extra = lazy(() => import('./Extra.jsx'));",
    'export default function App() {',
    '  const [extra, setExtra] = useState(false);',
    '  return (',
    '    <main>',
    '      <Badge />',
    '      <Card />',
    '      <Menu />',
    '      <Clock />',
    '      <button id="more" type="button" onClick={() => setExtra(true)}>More</button>',
    '      {extra ? <Suspense fallback={null}><Extra /></Suspense> : null}',
    '    </main>',
    '  );',
    '}',
    ''
  ].join('\n'),
  'src/Card.jsx': "import './Card.css';\nexport default function Card() {\n  return <section id=\"card\" className=\"card\"><h2 id=\"card-title\">Plans</h2></section>;\n}\n",
  'src/Card.css': '.card { padding: 12px; background: rgb(255, 255, 255); }\n',
  'src/Badge.jsx': 'export default function Badge() {\n  return <p id="badge">New</p>;\n}\n',
  'src/Menu.jsx': [
    "import { useState } from 'react';",
    'export default function Menu() {',
    '  const [open, setOpen] = useState(false);',
    '  return (',
    '    <nav>',
    '      <button id="menu-button" type="button" onClick={() => setOpen(true)}>Menu</button>',
    '      {open ? <ul id="menu-list"><li>Account</li></ul> : null}',
    '    </nav>',
    '  );',
    '}',
    ''
  ].join('\n'),
  'src/Clock.jsx': [
    "import { useEffect, useState } from 'react';",
    'export default function Clock() {',
    '  const [ticks, setTicks] = useState(0);',
    '  const [slide, setSlide] = useState(0);',
    "  const hasCarousel = location.search.includes('carousel');",
    "  const carouselMs = location.search.includes('carousel=slow') ? 2500 : 400;",
    '  useEffect(() => {',
    "    if (!location.search.includes('clock')) return undefined;",
    '    const timer = setInterval(() => setTicks(n => n + 1), 400);',
    '    return () => clearInterval(timer);',
    '  }, []);',
    '  useEffect(() => {',
    '    if (!hasCarousel) return undefined;',
    '    const timer = setInterval(() => setSlide(n => (n + 1) % 3), carouselMs);',
    '    return () => clearInterval(timer);',
    '  }, [hasCarousel]);',
    '  return (',
    '    <>',
    '      <output id="clock">{ticks}</output>',
    '      {hasCarousel ? <div id="carousel" style={{ transform: `translateX(-${slide * 10}px)` }}>Carousel</div> : null}',
    '    </>',
    '  );',
    '}',
    ''
  ].join('\n'),
  'src/Extra.jsx': "import './Extra.css';\nexport default function Extra() {\n  return <aside id=\"extra\" className=\"extra\">Extra</aside>;\n}\n",
  'src/Extra.css': '.extra { margin-top: 8px; }\n'
};

let browser: Browser;
let bundle: string;
beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  [browser, bundle] = await Promise.all([launch(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);
afterAll(async () => { await browser?.close(); });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

interface Compare {
  editedFiles: string[];
  externalEditedFiles: string[];
}

async function openApp(query = '', opts?: { now?: () => number }) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-vite-')));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-vite-cache-'));
  const modules = path.join(dir, 'node_modules');
  cleanups.push(() => {
    // The link to the repo's packages goes first, so removing the project can't follow it
    if (fs.existsSync(modules)) fs.unlinkSync(modules);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(cache, { recursive: true, force: true, maxRetries: 5 });
  });
  // Saved well before the page loads, so only later saves count
  const before = new Date(Date.now() - 60_000);
  for (const [rel, content] of Object.entries(APP_FILES)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    fs.utimesSync(file, before, before);
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), modules, 'junction');
  await initProject(dir, { registry: new SkillRegistry() });
  installAgentHooks(dir, ['claude'], { kinds: ['blink'] });

  const vitePort = await freePort();
  const vite: ViteDevServer = await createServer({
    root: dir,
    configFile: false,
    cacheDir: cache,
    logLevel: 'silent',
    plugins: [react()],
    optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-dev-runtime'] },
    server: { host: '127.0.0.1', port: vitePort, strictPort: true, fs: { allow: [dir, ROOT] } }
  });
  await vite.listen();
  cleanups.push(() => vite.close());

  let bridge: Bridge = await startBridge({
    projectDir: dir,
    port: 0,
    ...(opts?.now ? { blinkOptions: { now: opts.now } } : {})
  });
  cleanups.push(() => bridge.close());
  await waitForLuciServer(bridge.url);

  const ctx: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  cleanups.push(() => ctx.close());
  await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
  const page: Page = await ctx.newPage();
  page.setDefaultNavigationTimeout(30_000);

  const compares: Compare[] = [];
  const quietContexts: number[] = [];
  const summaries: BlinkSummary[] = [];
  page.on('response', res => {
    const req = res.request();
    if (req.method() !== 'POST') return;
    if (res.url().endsWith('/blink/context')) {
      const mode = (req.postDataJSON() as { mode?: string }).mode;
      if (mode === 'quiet') {
        quietContexts.push(Date.now());
        return;
      }
      if (mode !== 'compare') return;
      void res.json().then(body => compares.push(body as Compare)).catch(() => {});
    } else if (res.url().endsWith('/blink/summary') && res.status() >= 200 && res.status() < 300) {
      const payload = req.postDataJSON() as BlinkSummary | null;
      void res.json().then(() => { if (payload) summaries.push(payload); }).catch(() => {});
    }
  });

  const settled = async () => {
    await page.locator('#card').waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => Object.keys(sessionStorage).some(k => k.startsWith('luci.blink.rollingBaseline')), null, { timeout: 30_000 });
    await page.waitForTimeout(1_200);
  };
  await page.goto(`http://127.0.0.1:${vitePort}/${query}`);
  await settled();

  const hook = (fixture: string, phase: string[], change: (payload: Record<string, unknown>) => void) => {
    const payload = JSON.parse(fs.readFileSync(path.join(FIXTURES, fixture), 'utf8')) as Record<string, unknown>;
    payload['cwd'] = dir;
    payload['session_id'] = SESSION;
    change(payload);
    const run = spawnSync(process.execPath, [path.join(dir, BLINK_SHIM_REL), '--agent', 'claude', ...phase], {
      cwd: dir,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      windowsHide: true
    });
    expect(run.status).toBe(0);
  };
  const toolHook = (fixture: string, phase: string[], rel: string) => hook(fixture, phase, payload => {
    payload['tool_use_id'] = `toolu_${rel}`;
    (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(dir, rel);
  });

  const blinkJson = path.join(dir, '.luci', 'local', 'blink.json');
  return {
    dir,
    page,
    compares,
    quietContexts,
    summaries,
    settled,
    before: (rel: string) => toolHook('pre-tool-use-edit.json', ['--phase', 'pre'], rel),
    shellBefore: (tool: 'PowerShell' | 'Bash' = 'PowerShell') => hook('pre-tool-use-powershell.json', ['--phase', 'pre'], payload => {
      payload['tool_name'] = tool;
    }),
    save: (rel: string, from: string, to: string) => {
      const file = path.join(dir, rel);
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain(from);
      fs.writeFileSync(file, text.replace(from, to), 'utf8');
    },
    after: (rel: string) => toolHook('post-tool-use-edit.json', [], rel),
    stop: () => hook('stop.json', ['--phase', 'stop'], () => {}),
    summary: (): BlinkSummary | null => (fs.existsSync(blinkJson)
      ? JSON.parse(fs.readFileSync(blinkJson, 'utf8')) as BlinkSummary
      : null),
    restartServe: async () => {
      const port = Number(new URL(bridge.url).port);
      await bridge.close();
      bridge = await startBridge({
        projectDir: dir,
        port,
        ...(opts?.now ? { blinkOptions: { now: opts.now } } : {})
      });
      await waitForLuciServer(bridge.url);
    }
  };
}

const style = (page: Page, selector: string, prop: string) =>
  page.evaluate(([s, p]) => getComputedStyle(document.querySelector(s!)!).getPropertyValue(p!), [selector, prop]);
const text = (page: Page, selector: string) => page.locator(selector).textContent();
const where = (summary: BlinkSummary) => summary.findings.map(f => JSON.stringify(f)).join('\n');

describe('Blink compares at the end of the agent turn (real Vite and React)', { timeout: 90_000 }, () => {
  it('compares once for a turn that edits three files, and only after Stop', async () => {
    const app = await openApp();
    const edits = ['src/Card.jsx', 'src/Card.css', 'src/Badge.jsx'];
    for (const rel of edits) app.before(rel);
    app.save('src/Card.jsx', 'Plans', 'Our plans');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    app.save('src/Badge.jsx', 'New', 'Newest');
    await expect.poll(() => text(app.page, '#card-title')).toBe('Our plans');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    await expect.poll(() => text(app.page, '#badge')).toBe('Newest');
    for (const rel of edits) app.after(rel);
    await app.page.waitForTimeout(1_500);
    expect(app.compares).toHaveLength(0);

    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.status ?? null).not.toBeNull();
    await app.page.waitForTimeout(2_000);
    expect(app.compares).toHaveLength(1);
    expect([...app.compares[0]!.editedFiles].sort()).toEqual([...edits].sort());
    expect(app.compares[0]!.externalEditedFiles).toEqual([]);
    const summary = app.summary()!;
    expect(summary.counts.sideEffects).toBe(0);
    expect(summary.counts.askedFor + summary.counts.movedAlong).toBeGreaterThan(0);
  });

  it('compares a CSS-only turn and a component-only turn, and stays quiet for a lazy import', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 30px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('30px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);

    await app.page.waitForTimeout(1_200);
    app.before('src/Badge.jsx');
    app.save('src/Badge.jsx', 'New', 'Newest');
    await expect.poll(() => text(app.page, '#badge')).toBe('Newest');
    app.after('src/Badge.jsx');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(2);
    const kept = app.summary()!;
    expect(kept.counts.askedFor).toBeGreaterThan(0);
    expect(kept.counts.sideEffects).toBe(0);

    await app.page.waitForTimeout(1_200);
    await app.page.click('#more');
    await app.page.locator('#extra').waitFor();
    // Longer than the wait for a record after a change on disk
    await app.page.waitForTimeout(4_500);
    expect(app.compares).toHaveLength(2);
    expect(app.summary()).toEqual(kept);
  });

  it('reports a file saved outside the agent after waiting for a record, never as clean', async () => {
    const app = await openApp();
    app.save('src/Card.css', 'padding: 12px', 'padding: 40px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('40px');
    await app.page.waitForTimeout(1_000);
    expect(app.compares).toHaveLength(0);
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    expect(app.compares[0]!.editedFiles).toEqual([]);
    expect(app.compares[0]!.externalEditedFiles).toContain('src/Card.css');
    await expect.poll(() => app.summary()?.status ?? null).toBe('not-checked');
    expect(app.summary()!.counts.notChecked).toBeGreaterThan(0);
    expect(where(app.summary()!)).toMatch(/changed outside your agent|a shared file was edited/);
  });

  it('keeps the earlier result after a declined edit, and compares the next turn', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.stop();
    await app.page.waitForTimeout(3_000);
    expect(app.summary()).toBeNull();

    const count = app.compares.length;
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 22px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('22px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(count + 1);
    await expect.poll(() => app.summary()?.status ?? null).not.toBeNull();
  });

  it('leaves out a ticking clock, and a menu the person opens during the turn is no side effect', async () => {
    const app = await openApp('?clock');
    // Wait until #clock is marked as page activity in the rolling baseline before the turn
    await expect.poll(() => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { elements?: unknown[][] };
      const clockEl = parsed.elements?.find(el => el[4] === '#clock');
      return clockEl?.[22] === 1;
    }), { timeout: 15_000 }).toBe(true);
    app.before('src/Card.css');
    await app.page.click('#menu-button');
    await app.page.locator('#menu-list').waitFor();
    app.save('src/Card.css', 'padding: 12px', 'padding: 26px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('26px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.status ?? null).not.toBeNull();
    const summary = app.summary()!;
    expect(summary.counts.sideEffects).toBe(0);
    expect(where(summary)).not.toContain('clock');
  });

  it('compares once against the baseline from before the turn after a reload and a luci serve restart', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('34px');
    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await app.restartServe();
    await app.page.waitForTimeout(1_500);
    expect(app.compares).toHaveLength(0);

    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0).toBeGreaterThan(0);
  });

  it('shows the last result again after a reload, and says why in the console when the panel resets', async () => {
    const app = await openApp();
    const logs: string[] = [];
    app.page.on('console', msg => { if (msg.text().startsWith('Luci Blink:')) logs.push(msg.text()); });
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 36px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('36px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
    const kept = app.summary()!;
    expect(kept.counts.askedFor).toBeGreaterThan(0);
    const savedResult = () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult'));
    await expect.poll(async () => {
      const raw = await savedResult();
      return raw ? (JSON.parse(raw) as { summary?: BlinkSummary }).summary ?? null : null;
    }, { timeout: 10_000 }).toEqual(kept);

    logs.length = 0;
    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await app.settled();
    await expect.poll(() => logs.some(line => line.includes('showing the result saved before the reload again')), { timeout: 15_000 }).toBe(true);
    expect(logs.some(line => line.includes('panel reset'))).toBe(false);
    expect(JSON.parse((await savedResult())!).summary).toEqual(kept);
    // Nothing was posted again: the result in blink.json is the one from the turn
    expect(app.summary()).toEqual(kept);
    expect(app.compares).toHaveLength(1);
  });

  it('does not show the saved result again after a window size change before reload (hand test 8.3)', async () => {
    const app = await openApp();
    const logs: string[] = [];
    app.page.on('console', msg => { if (msg.text().startsWith('Luci Blink:')) logs.push(msg.text()); });

    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 36px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('36px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);

    const savedResult = () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult'));
    await expect.poll(async () => {
      const raw = await savedResult();
      return raw ? (JSON.parse(raw) as { viewport?: { width: number; height: number } }).viewport ?? null : null;
    }, { timeout: 10_000 }).toEqual({ width: 1280, height: 900 });

    // Resize to 640x900 and wait for resize settle before reloading (reset-quiet saves 640x900 baseline)
    await app.page.setViewportSize({ width: 640, height: 900 });
    await expect.poll(() => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      return raw ? (JSON.parse(raw) as { viewport?: { width: number; height: number } }).viewport?.width ?? null : null;
    }), { timeout: 10_000 }).toBe(640);

    logs.length = 0;
    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await app.settled();

    await expect.poll(() => logs.some(line =>
      line === 'Luci Blink: panel reset on /: the window size changed after the reload, so the saved result is not shown again'
    ), { timeout: 15_000 }).toBe(true);
    expect(logs.filter(line => line.includes('panel reset') || line.includes('showing the result saved before the reload again'))).toHaveLength(1);
    expect(logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(false);
    expect(await savedResult()).toBeNull();

    // Open Changes tab and confirm it shows "No visible change on this page."
    await clickBlink(app.page);
    await app.page.locator('[data-tab="changes"]').click();
    await expect.poll(() => app.page.locator('[data-part="changes-summary"]').innerText()).toBe(BLINK_TEXT.noVisibleChange);
  });

  it('does not show the saved result again on immediate reload right after resize before debounce settles', async () => {
    const app = await openApp();
    const logs: string[] = [];
    app.page.on('console', msg => { if (msg.text().startsWith('Luci Blink:')) logs.push(msg.text()); });

    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 36px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('36px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult')), { timeout: 10_000 }).not.toBeNull();

    logs.length = 0;
    await app.page.setViewportSize({ width: 640, height: 900 });
    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await app.settled();

    await expect.poll(() => logs.some(line =>
      line === 'Luci Blink: panel reset on /: the window size changed after the reload, so the saved result is not shown again'
    ), { timeout: 15_000 }).toBe(true);
    expect(logs.filter(line => line.includes('panel reset') || line.includes('showing the result saved before the reload again'))).toHaveLength(1);
    expect(logs.some(line => line.includes('showing the result saved before the reload again'))).toBe(false);
    expect(await app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult'))).toBeNull();
  });

  it('B3: 120s preview keeps turn-start baseline, then Stop compares all edits from turn start', async () => {
    let offsetMs = 0;
    const app = await openApp('', { now: () => Date.now() + offsetMs });
    const startStored = await app.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('luci.blink.rollingBaseline')!) as { serverBaselineAt: number }
    );

    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');

    // Second edit stalls at permission prompt for > 120s
    app.before('src/Badge.jsx');
    offsetMs = 125_000;

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(app.compares[0]!.editedFiles).toEqual(['src/Card.css']);
    const previewStored = await app.page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('luci.blink.rollingBaseline')!) as { serverBaselineAt: number }
    );
    expect(previewStored.serverBaselineAt).toBe(startStored.serverBaselineAt);

    // Polling while still waiting for approval does not re-compare
    await app.page.waitForTimeout(1_000);
    expect(app.compares).toHaveLength(1);

    // Approve second edit and finish turn with Stop
    app.save('src/Badge.jsx', 'New', 'Newest');
    await expect.poll(() => text(app.page, '#badge')).toBe('Newest');
    app.after('src/Badge.jsx');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    expect([...app.compares[1]!.editedFiles].sort()).toEqual(['src/Badge.jsx', 'src/Card.css']);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(1);
    expect(app.summary()!.counts.sideEffects).toBe(0);
  });

  it('B3 (hand test 7.2): denied edit past 120s with no Stop closes, then a hand save is reported', async () => {
    let offsetMs = 0;
    const app = await openApp('', { now: () => Date.now() + offsetMs });

    app.before('src/Card.css');
    offsetMs = 125_000;

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    expect(app.compares[0]!.editedFiles).toEqual([]);
    expect(app.summary()).toBeNull();

    // Hand save outside any turn (mtime ahead of the simulated server clock)
    app.save('src/Card.css', 'padding: 12px', 'padding: 38px');
    const future = new Date(Date.now() + offsetMs + 2_000);
    fs.utimesSync(path.join(app.dir, 'src/Card.css'), future, future);
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('38px');

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
    expect(where(app.summary()!)).toContain('was changed outside your agent.');
  });

  async function openChangesSummary(page: Page): Promise<string> {
    const changesTab = page.locator('[data-tab="changes"]');
    if ((await changesTab.count()) === 0) {
      await clickBlink(page);
    }
    await changesTab.click();
    return (await page.locator('[data-part="changes-summary"]').innerText()).trim();
  }

  it('B4 (1/4): same-size reload mid-turn shows reload line while open, then compares as usual at Stop', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('34px');
    app.after('src/Card.css');

    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    expect(app.compares).toHaveLength(0);

    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    await expect.poll(() => openChangesSummary(app.page), { timeout: 10_000 }).toBe(BLINK_TEXT.cleanSummary);
  });

  it('B4 (2/4): window size changed before mid-turn reload shows reload line while open and after Stop', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('34px');
    app.after('src/Card.css');

    // Resize before reload and wait for baseline to record lostInTurn at the new size
    await app.page.setViewportSize({ width: 640, height: 900 });
    await expect.poll(() => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      return raw ? Boolean((JSON.parse(raw) as { lostInTurn?: boolean }).lostInTurn) : false;
    }), { timeout: 10_000 }).toBe(true);

    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    await expect.poll(() => openChangesSummary(app.page), { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
  });

  it('B4 (3/4): window size changed with mid-turn reload shows reload line while open and after Stop', async () => {
    const app = await openApp();
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('34px');
    app.after('src/Card.css');

    await app.page.setViewportSize({ width: 640, height: 900 });
    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    await expect.poll(() => openChangesSummary(app.page), { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
  });

  it('B4 (4/4): stored baseline missing or lost: true on mid-turn reload shows reload line while open and after Stop', async () => {
    // Missing stored baseline on mid-turn reload
    const appMissing = await openApp();
    appMissing.before('src/Card.css');
    appMissing.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(appMissing.page, '#card', 'padding-top')).toBe('34px');
    appMissing.after('src/Card.css');

    await appMissing.page.evaluate(() => sessionStorage.removeItem('luci.blink.rollingBaseline'));
    await appMissing.page.reload();
    await appMissing.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(appMissing.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    appMissing.stop();
    await expect.poll(() => appMissing.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => appMissing.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    await expect.poll(() => openChangesSummary(appMissing.page), { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    // Stored baseline marked lost: true on mid-turn reload
    const appLost = await openApp();
    appLost.before('src/Card.css');
    appLost.save('src/Card.css', 'padding: 12px', 'padding: 34px');
    await expect.poll(() => style(appLost.page, '#card', 'padding-top')).toBe('34px');
    appLost.after('src/Card.css');

    await appLost.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      const parsed = JSON.parse(raw!) as { serverBaselineAt: number; route: string };
      sessionStorage.setItem('luci.blink.rollingBaseline', JSON.stringify({
        v: 2,
        lost: true,
        route: parsed.route,
        serverBaselineAt: parsed.serverBaselineAt
      }));
    });
    await appLost.page.reload();
    await appLost.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(appLost.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    appLost.stop();
    await expect.poll(() => appLost.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => appLost.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    await expect.poll(() => openChangesSummary(appLost.page), { timeout: 10_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
  });

  it('wave 4 C6: an agent reads no result from before a command that ran without a page, and still reads one an open page confirmed', async () => {
    const app = await openApp();
    const recent = async () => {
      const result = await handleTool('get_design_checks', {}, { registry: new SkillRegistry(), cwd: app.dir });
      return /## Recent page changes\n([^#]*)/.exec(result.content.map(c => c.text).join('\n'))?.[1]?.trim();
    };
    const config = 'tailwind.config.js';
    fs.writeFileSync(path.join(app.dir, config), 'export default {};\n');
    fs.utimesSync(path.join(app.dir, config), new Date(0), new Date(0));
    app.before('src/Badge.jsx');
    app.save('src/Badge.jsx', 'New', 'Newest');
    await expect.poll(() => text(app.page, '#badge')).toBe('Newest');
    app.after('src/Badge.jsx');
    app.stop();
    await expect.poll(() => app.summaries.length, { timeout: 15_000 }).toBe(1);
    const result = `- Side effects: 0 waiting for you\n- Status: ${BLINK_TEXT.cleanSummary}`;
    expect(await recent()).toBe(result);

    // The command changes nothing: the open page says the result still holds
    await app.page.waitForTimeout(1_500);
    app.shellBefore('Bash');
    expect(await recent()).toBe(`- Status: ${BLINK_TEXT.previewDetail}`);
    app.stop();
    await expect.poll(recent, { timeout: 5_000 }).toBe(result);
    expect(app.compares).toHaveLength(1);
    expect({ ...app.summary()!, updatedAt: '' }).toEqual({ ...app.summaries[0]!, updatedAt: '' });

    // The command changes a shared file and the open page shows nothing of it: the older result is not confirmed
    app.shellBefore('Bash');
    app.save(config, 'export', '/* changed */ export');
    app.stop();
    await app.page.waitForTimeout(3_000);
    expect(await recent()).toBe(`- Status: ${BLINK_TEXT.guardError}`);

    // The command changes a file while no page is open
    await app.page.goto('about:blank');
    app.shellBefore('Bash');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    app.stop();
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(await recent()).toBe(`- Status: ${BLINK_TEXT.guardError}`);

    // The page is back: it says what it could not check
    await app.page.goBack();
    await expect.poll(recent, { timeout: 20_000 }).toContain('Changes not checked');
    await app.page.waitForTimeout(3_000);
    expect(await recent()).not.toContain('Only the changes you asked for');
  });

  it('B7: shell-only turn with a menu opened stays quiet, and hand save after Stop is not blamed on a command', async () => {
    const app = await openApp();
    app.shellBefore('PowerShell');
    await app.page.click('#menu-button');
    await app.page.locator('#menu-list').waitFor();
    app.stop();

    await app.page.waitForTimeout(2_000);
    expect(app.compares).toHaveLength(0);
    expect(app.summary()).toBeNull();

    // Hand save after Stop is attributed to "changed outside your agent", never "changed by a command"
    app.save('src/Card.css', 'background: rgb(255, 255, 255)', 'background: rgb(240, 249, 255)');
    await expect.poll(() => style(app.page, '#card', 'background-color')).toBe('rgb(240, 249, 255)');
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
    expect(app.summary()!.findings[0]?.reason).toBe('1 change not checked. src/Card.css was changed outside your agent.');
  });

  it('B7: reports singular and plural changed-by-a-command lines, and Keep changes ends post-Esc command state', async () => {
    // 1. Singular: command changes only #card (background) -> 1 change not checked
    const app = await openApp();
    app.shellBefore('PowerShell');
    app.save('src/Card.css', 'background: rgb(255, 255, 255)', 'background: rgb(240, 249, 255)');
    await expect.poll(() => style(app.page, '#card', 'background-color')).toBe('rgb(240, 249, 255)');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
    expect(app.summary()!.findings[0]?.reason).toBe(
      "1 change not checked. src/Card.css was changed by a command, so Luci couldn't check it."
    );

    // 2. Esc during a command (no Stop) -> plural changed-by-a-command (#card + #card-title via padding) -> Keep changes -> hand save
    app.shellBefore('PowerShell');
    app.save('src/Card.css', 'padding: 12px', 'padding: 24px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('24px');
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(2);
    expect(app.summary()!.findings[0]?.reason).toBe(
      "2 changes not checked. src/Card.css was changed by a command, so Luci couldn't check it."
    );

    // Open Changes tab and click Keep changes to end the post-Esc command state
    await clickBlink(app.page);
    await app.page.locator('[data-tab="changes"]').click();
    await app.page.locator('[data-action="keep-changes"]').click();
    await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('no-change');

    // Subsequent hand save is reported as changed outside your agent, not by a command
    app.save('src/Card.css', 'background: rgb(240, 249, 255)', 'background: rgb(254, 243, 199)');
    await expect.poll(() => style(app.page, '#card', 'background-color')).toBe('rgb(254, 243, 199)');
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(3);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(4);
    expect(app.summary()!.findings[0]?.reason).toBe('1 change not checked. src/Card.css was changed outside your agent.');
  });

  it('B8: shows mid-turn stopped line with Keep changes visible after Esc during a command, and Keep changes clears it', async () => {
    let offsetMs = 0;
    const app = await openApp('', { now: () => Date.now() + offsetMs });

    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.shellBefore('PowerShell');

    // Esc during the PowerShell step -> 120s passes with no Stop
    offsetMs = 125_000;
    await expect.poll(() => openChangesSummary(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.midTurnStopped);
    expect(app.compares).toHaveLength(0);

    const keepBtn = app.page.locator('[data-action="keep-changes"]');
    expect(await keepBtn.count()).toBe(1);
    expect(await keepBtn.isVisible()).toBe(true);

    await keepBtn.click();
    await expect.poll(() => openChangesSummary(app.page), { timeout: 10_000 }).toBe(BLINK_TEXT.noVisibleChange);
    await expect.poll(() => keepBtn.count(), { timeout: 10_000 }).toBe(0);
    await app.page.waitForTimeout(1_000);
    expect(app.compares).toHaveLength(0);
  });

  it('B8: after mid-turn stop, a next turn ending in Stop compares everything from the start of the first turn, while shell-only past 120s never shows the line', async () => {
    // Shell-only turn past 120s never shows the mid-turn line or "Changes not checked" pill
    let shellOffsetMs = 0;
    const shellApp = await openApp('', { now: () => Date.now() + shellOffsetMs });
    shellApp.shellBefore('PowerShell');
    shellOffsetMs = 125_000;
    await shellApp.page.waitForTimeout(1_200);
    expect(shellApp.compares).toHaveLength(0);
    expect(shellApp.summary()).toBeNull();
    expect(await shellApp.page.locator('[data-part="result-pill"]').count()).toBe(0);

    // Finish an edit, then simulate Esc during a command -> mid-turn line shows
    let offsetMs = 0;
    const app = await openApp('', { now: () => Date.now() + offsetMs });
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.shellBefore('PowerShell');
    offsetMs = 125_000;
    await expect.poll(() => openChangesSummary(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.midTurnStopped);

    // Next turn edits Badge.jsx and finishes with Stop -> compares both turns together from turn 1 start
    app.before('src/Badge.jsx');
    app.save('src/Badge.jsx', 'New', 'Newest');
    await expect.poll(() => text(app.page, '#badge')).toBe('Newest');
    app.after('src/Badge.jsx');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    expect([...app.compares[0]!.editedFiles].sort()).toEqual(['src/Badge.jsx', 'src/Card.css']);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(1);
    expect(app.summary()!.counts.sideEffects).toBe(0);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('B7/B8 batch 4 checks: two commands before Stop still reads changed by a command; same-turn Stop after 125s compares from turn start; reload while mid-turn line shows keeps Keep changes visible', async () => {
    // 1. Two commands (first edits Card.css, second runs after, then Stop) still reads "changed by a command"
    const cmdApp = await openApp();
    cmdApp.shellBefore('PowerShell');
    cmdApp.save('src/Card.css', 'background: rgb(255, 255, 255)', 'background: rgb(240, 249, 255)');
    await expect.poll(() => style(cmdApp.page, '#card', 'background-color')).toBe('rgb(240, 249, 255)');
    cmdApp.shellBefore('Bash');
    cmdApp.stop();
    await expect.poll(() => cmdApp.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => cmdApp.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
    expect(cmdApp.summary()!.findings[0]?.reason).toBe(
      "1 change not checked. src/Card.css was changed by a command, so Luci couldn't check it."
    );

    // 2. Edit, then command, then 125s, then Stop in the same turn -> mid-turn line clears and compares from turn start
    let offsetMs = 0;
    const sameTurnApp = await openApp('', { now: () => Date.now() + offsetMs });
    sameTurnApp.before('src/Card.css');
    sameTurnApp.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(sameTurnApp.page, '#card', 'padding-top')).toBe('28px');
    sameTurnApp.after('src/Card.css');
    sameTurnApp.shellBefore('PowerShell');
    offsetMs = 125_000;
    await expect.poll(() => openChangesSummary(sameTurnApp.page), { timeout: 15_000 }).toBe(BLINK_TEXT.midTurnStopped);

    sameTurnApp.stop();
    await expect.poll(() => sameTurnApp.compares.length, { timeout: 15_000 }).toBe(1);
    expect(sameTurnApp.compares[0]!.editedFiles).toEqual(['src/Card.css']);
    await expect.poll(() => sameTurnApp.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(sameTurnApp.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    await expect.poll(() => openChangesSummary(sameTurnApp.page), { timeout: 10_000 }).toBe(BLINK_TEXT.cleanSummary);

    // 3. Reload while mid-turn line shows -> "Changes not checked: the page reloaded during your agent's turn." with Keep changes visible
    let reloadOffsetMs = 0;
    const reloadApp = await openApp('', { now: () => Date.now() + reloadOffsetMs });
    reloadApp.before('src/Card.css');
    reloadApp.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(reloadApp.page, '#card', 'padding-top')).toBe('28px');
    reloadApp.after('src/Card.css');
    reloadApp.shellBefore('PowerShell');
    reloadOffsetMs = 125_000;
    await expect.poll(() => openChangesSummary(reloadApp.page), { timeout: 15_000 }).toBe(BLINK_TEXT.midTurnStopped);

    await reloadApp.page.reload();
    await reloadApp.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummary(reloadApp.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    const keepBtn = reloadApp.page.locator('[data-action="keep-changes"]');
    expect(await keepBtn.count()).toBe(1);
    expect(await keepBtn.isVisible()).toBe(true);
  });
});

async function openChangesSummaryForRetest(page: Page): Promise<string> {
  const changesTab = page.locator('[data-tab="changes"]');
  if ((await changesTab.count()) === 0) {
    await clickBlink(page);
  }
  await changesTab.click();
  return (await page.locator('[data-part="changes-summary"]').innerText()).trim();
}

describe('On spec tells the gate which edits it checked (real Vite and React)', { timeout: 90_000 }, () => {
  it('On spec A6: a hot reloaded edit counts soon, one with no hot reload after 2 seconds', async () => {
    const app = await openApp();
    const store = new SpecStore(app.dir);
    const checkedAt = () => Date.parse(store.readState().lastCheckedAt ?? '') || 0;
    const lastEditAt = () => fs.readFileSync(path.join(app.dir, '.luci', 'local', 'edited-files.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { phase: string; serverAt: number }).filter(r => r.phase === 'post').at(-1)!.serverAt;

    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 30px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('30px');
    app.after('src/Card.css');
    // The hot reload came before the edit's record and after the file was written: it shows this edit
    const hotReloaded = lastEditAt();
    await expect.poll(checkedAt, { timeout: 5_000, interval: 50 }).toBeGreaterThanOrEqual(hotReloaded);
    expect(checkedAt() - hotReloaded).toBeLessThan(2_000);

    fs.writeFileSync(path.join(app.dir, 'server.js'), '// One\n');
    app.before('server.js');
    app.save('server.js', 'One', 'Two');
    app.after('server.js');
    const notOnPage = lastEditAt();
    await expect.poll(checkedAt, { timeout: 8_000, interval: 50 }).toBeGreaterThanOrEqual(notOnPage);
    expect(checkedAt() - notOnPage).toBeGreaterThanOrEqual(2_000);
  });
});

describe('Hand re-test fixes (9 Dec)', { timeout: 90_000 }, () => {
  it('re-test B-2: mid-turn reload during 2-minute preview or open turn does not send repeated POST /blink/context requests on animation ticks', async () => {
    // 1. Open turn + mid-turn reload with a style-ticking carousel element
    const openTurnApp = await openApp('?carousel=1');
    // Wait until the carousel is marked animatedQuiet in the rolling baseline before the turn
    await expect.poll(() => openTurnApp.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { elements?: unknown[][] };
      return Boolean(parsed.elements?.some(el => el[22] === 1));
    }), { timeout: 15_000 }).toBe(true);

    openTurnApp.before('src/Card.css');
    openTurnApp.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(openTurnApp.page, '#card', 'padding-top')).toBe('28px');
    openTurnApp.after('src/Card.css');

    await openTurnApp.page.reload();
    await openTurnApp.page.locator('#carousel').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummaryForRetest(openTurnApp.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);
    // Allow at most the first post-reload tick to repopulate animatedQuietElements
    await openTurnApp.page.waitForTimeout(1_000);
    const openCountAfterWarmup = openTurnApp.quietContexts.length;
    await openTurnApp.page.waitForTimeout(3_000);
    expect(openTurnApp.quietContexts.length - openCountAfterWarmup).toBe(0);

    // 2. 2-minute preview turn + mid-turn reload with both ticking clock and carousel
    let offsetMs = 0;
    const previewApp = await openApp('?clock=1&carousel=1', { now: () => Date.now() + offsetMs });
    previewApp.before('src/Card.css');
    previewApp.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(previewApp.page, '#card', 'padding-top')).toBe('28px');
    previewApp.after('src/Card.css');
    previewApp.before('src/Badge.jsx');
    offsetMs = 125_000;

    await expect.poll(() => previewApp.compares.length, { timeout: 15_000 }).toBe(1);
    await previewApp.page.reload();
    await previewApp.page.locator('#carousel').waitFor({ timeout: 30_000 });
    // Preview re-compares once after reload (or shows reload line), then stays idle without quiet POSTs
    await expect.poll(() => previewApp.compares.length, { timeout: 15_000 }).toBe(2);
    await previewApp.page.waitForTimeout(800);
    const previewCountAfterWarmup = previewApp.quietContexts.length;
    await previewApp.page.waitForTimeout(3_000);
    expect(previewApp.quietContexts.length - previewCountAfterWarmup).toBe(0);
  });

  it('re-test B-2: open turn, mid-turn reload with a slow style carousel sends no repeated POST /blink/context, and an edit after the reload is still checked', async () => {
    const app = await openApp('?carousel=slow');
    await expect.poll(() => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { elements?: unknown[][] };
      return Boolean(parsed.elements?.some(el => el[22] === 1));
    }), { timeout: 30_000 }).toBe(true);

    app.before('src/Card.css');

    await app.page.reload();
    await app.page.locator('#carousel').waitFor({ timeout: 30_000 });
    await expect.poll(() => openChangesSummaryForRetest(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloadedDuringTurn);

    await app.page.waitForTimeout(3_000);
    const countAfterWarmup = app.quietContexts.length;
    await app.page.waitForTimeout(8_000);
    expect(app.quietContexts.length - countAfterWarmup).toBe(0);

    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(app.compares).toHaveLength(1);
    expect(app.compares[0]!.editedFiles).toEqual(['src/Card.css']);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('re-test B-3: an interrupted turn with a finished edit and no Stop does not give the reload line on a fresh load', async () => {
    const app = await openApp();
    // Seed one on-spec verdict so the On spec pill is rendered on a clean fresh load and Changes can be opened
    new SpecStore(app.dir).saveVerdicts({
      components: [{
        id: 'spec-item::/',
        name: 'card',
        selector: '#card-title',
        page: '/',
        ruleFile: '.luci/design/card.design.md',
        state: 'on-spec',
        checkedAt: '2026-12-06T00:00:00.000Z',
        widthsChecked: [1280],
        matches: 1,
        differences: [],
        fixRounds: 0,
        needsHuman: false
      }]
    });
    const now = Date.now();
    const t2 = now - 6 * 60_000;
    const t1 = t2 - 60_000;
    const t0 = t1 - 60_000;
    const editedPath = path.join(app.dir, '.luci', 'local', 'edited-files.jsonl');
    fs.mkdirSync(path.dirname(editedPath), { recursive: true });
    const lines = [
      { phase: 'stop', serverAt: t0, agent: 'claude', session: SESSION },
      { phase: 'pre', serverAt: t1, file: 'src/Button.css', agent: 'claude', tool: 'Edit', toolUseId: 'toolu_button', session: SESSION },
      { phase: 'post', serverAt: t1 + 500, file: 'src/Button.css', agent: 'claude', tool: 'Edit', toolUseId: 'toolu_button', session: SESSION },
      { phase: 'pre', serverAt: t1 + 2_000, file: 'src/Card.css', agent: 'claude', tool: 'Edit', toolUseId: 'toolu_card_denied', session: SESSION },
      { phase: 'pre', serverAt: t2, file: 'src/Sidebar.css', agent: 'claude', tool: 'Edit', toolUseId: 'toolu_sidebar_denied', session: SESSION }
    ];
    fs.writeFileSync(editedPath, `${lines.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    // Delete rollingBaseline key and reload with server time at T2 + 6 min
    await app.page.evaluate(() => {
      sessionStorage.removeItem('luci.blink.rollingBaseline');
      sessionStorage.removeItem('luci.blink.rollingBaseline.lastResult');
    });
    await app.page.reload();
    await app.settled();

    // Open Changes tab: must show "No visible change on this page." and no saved result (not reload line)
    await expect.poll(() => openChangesSummaryForRetest(app.page), { timeout: 15_000 }).toBe(BLINK_TEXT.noVisibleChange);
    expect(await app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult'))).toBeNull();
    expect(app.compares).toHaveLength(0);

    // Adding a Stop alone triggers no compare
    app.stop();
    await app.page.waitForTimeout(1_500);
    expect(app.compares).toHaveLength(0);

    // A new pre, edit, post, and Stop is reported as usual
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    expect(app.compares[0]!.editedFiles).toEqual(['src/Card.css']);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('re-test B-4: mid-turn viewport resize after a Card.css border edit never reports a false No visible change at Stop', async () => {
    const expectedResizeLine = "Changes not checked: the window size changed during your agent's turn.";

    // 1. Edit lands BEFORE mid-turn viewport resize (no reload) -> shows resize not-checked line at Stop
    const appAfterEdit = await openApp();
    appAfterEdit.before('src/Card.css');
    appAfterEdit.save('src/Card.css', 'padding: 12px;', 'padding: 12px; border: 2px solid rgb(0, 0, 0);');
    await expect.poll(() => style(appAfterEdit.page, '#card', 'border-top-width')).toBe('2px');
    appAfterEdit.after('src/Card.css');
    // Wait for the watcher to freeze on the open turn before resizing
    await appAfterEdit.page.waitForTimeout(700);

    await appAfterEdit.page.setViewportSize({ width: 640, height: 900 });
    await expect.poll(() => appAfterEdit.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { viewport?: { width: number }; lostInTurn?: boolean };
      return parsed.viewport?.width === 640 && parsed.lostInTurn === true;
    }), { timeout: 10_000 }).toBe(true);

    appAfterEdit.stop();
    await expect.poll(() => appAfterEdit.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => appAfterEdit.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(expectedResizeLine);
    expect(appAfterEdit.summary()!.status).toBe('not-checked');
    await expect.poll(() => openChangesSummaryForRetest(appAfterEdit.page), { timeout: 10_000 }).toBe(expectedResizeLine);

    // 2. Mid-turn viewport resize BEFORE any edit lands -> compares as usual with no resize line at Stop
    const appBeforeEdit = await openApp();
    appBeforeEdit.before('src/Card.css');
    await appBeforeEdit.page.waitForTimeout(700);

    await appBeforeEdit.page.setViewportSize({ width: 640, height: 900 });
    await expect.poll(() => appBeforeEdit.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { viewport?: { width: number }; lostInTurn?: boolean };
      return parsed.viewport?.width === 640 && parsed.lostInTurn === true;
    }), { timeout: 10_000 }).toBe(true);

    appBeforeEdit.save('src/Card.css', 'padding: 12px;', 'padding: 12px; border: 2px solid rgb(0, 0, 0);');
    await expect.poll(() => style(appBeforeEdit.page, '#card', 'border-top-width')).toBe('2px');
    appBeforeEdit.after('src/Card.css');
    appBeforeEdit.stop();

    await expect.poll(() => appBeforeEdit.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => appBeforeEdit.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(appBeforeEdit.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('re-test B-2b: after a resize before any edit, an element that starts animating is still left out at Stop', async () => {
    const app = await openApp();

    // Open a turn before any edit lands
    app.before('src/Card.css');
    await app.page.waitForTimeout(700);

    // Resize the viewport before any edit lands
    await app.page.setViewportSize({ width: 640, height: 900 });
    await expect.poll(() => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { viewport?: { width: number }; lostInTurn?: boolean };
      return parsed.viewport?.width === 640 && parsed.lostInTurn === true;
    }), { timeout: 10_000 }).toBe(true);

    // Start an animation on #clock after the resize
    await app.page.evaluate(() => {
      const el = document.getElementById('clock');
      if (!el) return;
      let tick = 1;
      const id = window.setInterval(() => {
        el.textContent = String(tick++);
      }, 450);
      (window as unknown as { __retestB2bTimer?: number }).__retestB2bTimer = id;
    });
    // Allow several ticks so refreshShadow can observe and mark #clock as animatedQuiet
    await app.page.waitForTimeout(2_800);

    // Save the edit and finish the turn
    app.save('src/Card.css', 'padding: 12px;', 'padding: 28px;');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);

    const summary = app.summary()!;
    expect(summary.counts.sideEffects).toBe(0);
    expect(where(summary)).not.toContain('clock');
    expect(summary.counts.notChecked).toBe(0);
    expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('re-test B-1: an update signal that leaves Card.css unchanged keeps the missed-update line', async () => {
    const app = await openApp();
    // Load the second stylesheet (Extra.css) and let the baseline take it in before the turn
    await app.page.click('#more');
    await app.page.locator('#extra').waitFor({ timeout: 10_000 });
    await expect.poll(() => app.page.evaluate(() => (sessionStorage.getItem('luci.blink.rollingBaseline') ?? '').includes('#extra')), { timeout: 15_000 }).toBe(true);
    await app.page.waitForTimeout(1_200);

    app.before('src/Card.css');
    app.before('src/Extra.css');
    // Card.css: an update signal that carries no new CSS (same style text and a Card.css?t= request)
    await app.page.evaluate(async () => {
      const tag = Array.from(document.querySelectorAll('style[data-vite-dev-id]'))
        .find(s => (s.getAttribute('data-vite-dev-id') ?? '').endsWith('/src/Card.css'))!;
      tag.textContent = tag.textContent;
      await fetch(`/src/Card.css?t=${Date.now()}`);
    });
    // Extra.css: a real update
    app.save('src/Extra.css', 'margin-top: 8px;', 'margin-top: 20px;');
    await expect.poll(() => style(app.page, '#extra', 'margin-top')).toBe('20px');
    app.after('src/Card.css');
    app.after('src/Extra.css');
    app.stop();

    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 })
      .toBe(BLINK_TEXT.editedPageDidNotUpdate('src/Card.css'));
    expect(app.summary()!.status).toBe('not-checked');
    await expect.poll(() => openChangesSummaryForRetest(app.page), { timeout: 10_000 })
      .toBe(BLINK_TEXT.editedPageDidNotUpdate('src/Card.css'));
  });

  // ---- Batch 11, Q-1: the Changes tab says when a result is a preview --------------------------

  const PREVIEW_LINE = 'Your agent is still working. Final results show when it finishes.';
  const CLEAN_PREVIEW = 'Preview: only the changes you asked for.';

  /** The Changes tab as a person reads it: the headline and every line above the sections, in order. */
  async function readChangesTop(page: Page): Promise<{ lines: string[]; pill: string }> {
    const changesTab = page.locator('[data-tab="changes"]');
    if ((await changesTab.count()) === 0) {
      await clickBlink(page);
    }
    await changesTab.click();
    return page.evaluate(() => {
      const root = document.querySelector('luci-on-spec')!.shadowRoot!;
      return {
        lines: Array.from(root.querySelectorAll('[data-part="changes-panel"] > p')).map(p => (p.textContent ?? '').trim()),
        pill: (root.querySelector('[data-part="pill-live"]')?.textContent ?? '').trim()
      };
    });
  }
  const topLines = async (page: Page) => (await readChangesTop(page)).lines;

  /** The app with one On spec verdict: a clean result alone shows no pill, so the panel couldn't be opened. */
  async function openAppWithPill(opts: { now: () => number }) {
    const app = await openApp('', opts);
    new SpecStore(app.dir).saveVerdicts({
      components: [{
        id: 'spec-item::/', name: 'card', selector: '#card-title', page: '/', ruleFile: '.luci/design/card.design.md', state: 'on-spec',
        checkedAt: '2026-12-06T00:00:00.000Z', widthsChecked: [1280], matches: 1, differences: [], fixRounds: 0, needsHuman: false
      }]
    });
    await app.page.reload();
    await app.settled();
    return app;
  }

  /** A finished Card.css edit, then an edit that waits past the two minutes: Luci shows a preview. */
  async function openPreview() {
    let offsetMs = 0;
    const app = await openAppWithPill({ now: () => Date.now() + offsetMs });
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.before('src/Badge.jsx');
    offsetMs = 125_000;
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
    return app;
  }

  it('re-test 11 Q-1: a preview says so in the headline and the line under it, and both go at Stop even when the result is the same', async () => {
    const app = await openPreview();
    await expect.poll(() => topLines(app.page), { timeout: 10_000 }).toEqual([CLEAN_PREVIEW, PREVIEW_LINE]);
    // Only the Changes tab says it: the pill and the saved headline don't. Agents read the saved mark instead.
    expect((await readChangesTop(app.page)).pill).not.toMatch(/preview/i);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    const { preview, ...rest } = app.summary()!;
    expect(preview).toBe(true);
    expect(JSON.stringify(rest)).not.toMatch(/preview/i);

    // The waiting edit is denied, so the final result is the same as the preview's
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => topLines(app.page), { timeout: 10_000 }).toEqual([BLINK_TEXT.cleanSummary]);
    expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    expect(app.summary()).not.toHaveProperty('preview');

    // The finished result is remembered as finished
    await app.page.reload();
    await app.settled();
    await expect.poll(() => topLines(app.page), { timeout: 15_000 }).toEqual([BLINK_TEXT.cleanSummary]);
  });

  it('re-test 11 Q-1: a finished result that a preview keeps on screen gets no "Preview: "', async () => {
    let offsetMs = 0;
    const app = await openAppWithPill({ now: () => Date.now() + offsetMs });
    app.before('src/Card.css');
    app.save('src/Card.css', 'padding: 12px', 'padding: 28px');
    await expect.poll(() => style(app.page, '#card', 'padding-top')).toBe('28px');
    app.after('src/Card.css');
    app.stop();
    await expect.poll(() => app.summaries.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => topLines(app.page), { timeout: 10_000 }).toEqual([BLINK_TEXT.cleanSummary]);
    await app.page.waitForTimeout(1_200);

    // The next turn's only finished edit is a linked file outside the project, so the preview finds nothing new
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-outside-'));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, 'notes.md'), 'Notes\n', 'utf8');
    fs.symlinkSync(path.join(outside, 'notes.md'), path.join(app.dir, 'notes.md'));
    app.before('notes.md');
    app.after('notes.md');
    app.before('src/Badge.jsx');
    offsetMs = 125_000;
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    expect(app.compares[1]!.editedFiles).toEqual([]);
    await app.page.waitForTimeout(1_000);
    expect(app.summaries).toHaveLength(1);
    expect(await topLines(app.page)).toEqual([BLINK_TEXT.cleanSummary]);
  });

  it('re-test 11 Q-1: a reload during a preview still says it is a preview, until Stop', async () => {
    const app = await openPreview();
    await expect.poll(() => topLines(app.page), { timeout: 10_000 }).toEqual([CLEAN_PREVIEW, PREVIEW_LINE]);
    const savedPreview = () => app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline.lastResult');
      return raw ? (JSON.parse(raw) as { preview?: boolean }).preview ?? null : null;
    });
    expect(await savedPreview()).toBe(true);

    await app.page.reload();
    await app.page.locator('#card').waitFor({ timeout: 30_000 });
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => topLines(app.page), { timeout: 15_000 }).toEqual([CLEAN_PREVIEW, PREVIEW_LINE]);

    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(3);
    await expect.poll(() => topLines(app.page), { timeout: 10_000 }).toEqual([BLINK_TEXT.cleanSummary]);
    expect(await savedPreview()).not.toBe(true);
  });

  it('re-test 11 Q-1: every preview headline is lower case after "Preview: " except names, the line comes first under it, and side effects show only the line', async () => {
    const page = await openOnSpecGallery(browser, await captureBundle());
    try {
      await openGalleryTab(page, 'changes');
      const show = async (blink: Record<string, unknown>, result: Record<string, unknown> | null) => {
        await page.evaluate(({ blink: b, result: r }) => {
          const w = window as any;
          const base = { enabled: true, supported: true, editTrackingActive: true, ...b };
          w.__handle.update({ blink: { ...base, classification: r } });
        }, { blink, result });
        await page.waitForTimeout(50);
        return topLines(page);
      };
      const empty = {
        status: 'not-checked', changesNotChecked: true, partlyChecked: false, canShowCleanLine: false,
        sideEffects: [], askedFor: [], movedAlong: [], externalNotChecked: [], unattributedNotChecked: []
      };
      const headlines: Array<[string, string]> = [
        [BLINK_TEXT.cleanSummary, CLEAN_PREVIEW],
        [BLINK_TEXT.noVisibleChange, 'Preview: no visible change on this page.'],
        [BLINK_TEXT.missingAnnotated('Card'), "Preview: can't find Card on this page."],
        [BLINK_TEXT.sharedFileEdited('src/App.css'), 'Preview: changes not checked: a shared file was edited (src/App.css)'],
        [BLINK_TEXT.editedPageDidNotUpdate('src/Card.css'), "Preview: changes not checked: your agent edited src/Card.css, but the page didn't update."],
        [BLINK_TEXT.guardError, "Preview: changes not checked: Luci couldn't check your project's files."]
      ];
      for (const [summaryLine, want] of headlines) {
        expect(await show({ preview: true }, { ...empty, summaryLine })).toEqual([want, PREVIEW_LINE]);
        expect(await show({ preview: false }, { ...empty, summaryLine })).toEqual([summaryLine]);
      }
      // Lines that were already there stay, under the preview line
      expect(await show({ preview: true }, { ...empty, summaryLine: BLINK_TEXT.cleanSummary, statusDetail: 'Detail', coverageLine: 'Coverage' }))
        .toEqual([CLEAN_PREVIEW, PREVIEW_LINE, 'Detail', 'Coverage']);

      // Side effects have no headline: only the line
      const sideEffects = {
        ...empty, status: 'side-effects', changesNotChecked: false, summaryLine: null,
        sideEffects: [{ kind: 'rule', name: 'Card', component: 'Card', selector: '#g-card-1', structuralKey: 'k-card-1', reason: BLINK_TEXT.sharedComponentM1('Card'), descendantCount: 0 }]
      };
      expect(await show({ preview: true }, sideEffects)).toEqual([PREVIEW_LINE]);
      expect((await readChangesTop(page)).pill).not.toMatch(/preview/i);
      expect(await show({ preview: false }, sideEffects)).toEqual([]);

      // The hooks-missing and unsupported messages stay as they are
      expect(await show({ preview: true, supported: false }, { ...empty, summaryLine: BLINK_TEXT.unsupportedDevServer })).toEqual([BLINK_TEXT.unsupportedDevServer]);
      expect(await show({ preview: true, editTrackingActive: false }, null)).toEqual([BLINK_TEXT.hooksMissingLead, BLINK_TEXT.hooksMissingHint]);
      expect(await show({ preview: true, editTrackingActive: false }, { ...empty, summaryLine: BLINK_TEXT.hooksMissingLead, statusDetail: BLINK_TEXT.hooksMissingHint }))
        .toEqual([BLINK_TEXT.hooksMissingLead, BLINK_TEXT.hooksMissingHint]);
    } finally {
      await page.context().close();
    }
  });
});
