/// <reference lib="dom" />
/**
 * Blink 0.9 Milestone 1 performance & stability tests (plan §3.7 + batch 4 checks).
 * Run via `pnpm test:perf` so ~5,000-element and 50-turn runs stay isolated from parallel load.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launch } from '../../capture/test/browser.js';
import { buildToolbarBundle, openFixtureApp, textOf } from './blinkHelpers.js';

let browser: Browser;
let bundle: string;
beforeAll(async () => {
  [browser, bundle] = await Promise.all([launch(), buildToolbarBundle()]);
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function installPerfObserver(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __luciPerfObs?: {
        marks: Array<{ name: string; startTime: number }>;
        measures: Array<{ name: string; duration: number; startTime: number }>;
        longtasks: Array<{ duration: number; startTime: number }>;
      };
    };
    const store = {
      marks: [] as Array<{ name: string; startTime: number }>,
      measures: [] as Array<{ name: string; duration: number; startTime: number }>,
      longtasks: [] as Array<{ duration: number; startTime: number }>
    };
    w.__luciPerfObs = store;
    try {
      const mo = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.entryType === 'mark' && e.name.startsWith('luci:blink:')) {
            store.marks.push({ name: e.name, startTime: e.startTime });
          } else if (e.entryType === 'measure' && e.name.startsWith('luci:blink:')) {
            store.measures.push({ name: e.name, duration: e.duration, startTime: e.startTime });
          } else if (e.entryType === 'longtask') {
            store.longtasks.push({ duration: e.duration, startTime: e.startTime });
          }
        }
      });
      mo.observe({ entryTypes: ['mark', 'measure'] });
    } catch {
      // ignore
    }
    try {
      const lo = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          store.longtasks.push({ duration: e.duration, startTime: e.startTime });
        }
      });
      lo.observe({ entryTypes: ['longtask'] });
    } catch {
      // ignore if longtask unsupported
    }
  });
}

describe('Blink 0.9 Milestone 1 performance suite', { timeout: 240_000 }, () => {
  it('1. checks ~5,000 elements from settle with no chunk > 50 ms, total <= 2000 ms, and owner-chain cache hits', async () => {
    // 500 PerfCard instances * 10 elements each = ~5,000 elements
    const perfFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'perf-app',
        type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
      }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Perf App</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      'src/PerfCard.css': '.perf-card { padding: 4px; border: 1px solid #ddd; }\n.perf-label { color: #222; }\n',
      'src/PerfCard.jsx': [
        "import './PerfCard.css';",
        'export function PerfCard({ idx }) {',
        '  return (',
        '    <article className="perf-card">',
        '      <header><h3>Card {idx}</h3><span>Tag</span></header>',
        '      <p className="perf-label">Row <span>A</span> <span>B</span></p>',
        '      <footer><button type="button">Open</button></footer>',
        '    </article>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/App.jsx': [
        "import { PerfCard } from './PerfCard.jsx';",
        'export default function App() {',
        '  return (',
        '    <main id="perf-main">',
        '      <h1 id="perf-title">Directory</h1>',
        '      {Array.from({ length: 560 }, (_, i) => <PerfCard key={i} idx={i} />)}',
        '    </main>',
        '  );',
        '}',
        ''
      ].join('\n')
    };

    const resolveCalls: number[] = [];
    const app = await openFixtureApp({
      browser,
      bundle,
      cleanups,
      files: perfFiles,
      settleTimeoutMs: 120_000
    });
    // Install perf observer and reload so initial settle & turn are measured cleanly
    await installPerfObserver(app.page);
    app.page.on('request', req => {
      if (req.url().endsWith('/resolve')) resolveCalls.push(1);
    });
    await app.page.evaluate(() => sessionStorage.clear());
    await app.page.reload();
    await app.settled();
    // Wait until On spec (specWatcher) finishes its initial check before clearing perf marks
    await app.page.waitForFunction(
      () => sessionStorage.getItem(`luci.onSpec.baselines:${location.pathname}`) !== null,
      null,
      { timeout: 30_000 }
    );
    await app.page.waitForTimeout(300);

    // Clear initial-load marks, then run a real agent turn to measure from settle + first recalc
    await app.page.evaluate(() => {
      const w = window as unknown as { __luciPerfObs?: { marks: unknown[]; measures: unknown[]; longtasks: unknown[] } };
      if (w.__luciPerfObs) {
        w.__luciPerfObs.marks.length = 0;
        w.__luciPerfObs.measures.length = 0;
        w.__luciPerfObs.longtasks.length = 0;
      }
    });
    resolveCalls.length = 0;

    const prevCompares = app.compares.length;
    const prevServerAt = await app.page.evaluate(() => {
      try {
        return (JSON.parse(sessionStorage.getItem('luci.blink.rollingBaseline') ?? 'null') as { serverBaselineAt?: number } | null)?.serverBaselineAt ?? 0;
      } catch {
        return 0;
      }
    });
    app.before('src/PerfCard.css');
    app.save('src/PerfCard.css', 'color: #222;', 'color: #1f4e5f;');
    app.after('src/PerfCard.css');
    app.stop();
    await expect.poll(() => app.compares.length, { timeout: 120_000 }).toBe(prevCompares + 1);
    await expect.poll(() => app.summary()?.status ?? null, { timeout: 30_000 }).not.toBeNull();
    // Wait for packRollingBaselineChunked / sessionStorage write to finish too
    await app.page.waitForFunction(
      (prevAt) => {
        try {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { serverBaselineAt?: number };
          return (parsed.serverBaselineAt ?? 0) > prevAt;
        } catch {
          return false;
        }
      },
      prevServerAt,
      { timeout: 30_000 }
    );

    const perfData = await app.page.evaluate(() => {
      const w = window as unknown as {
        __luciPerfObs?: {
          marks: Array<{ name: string; startTime: number }>;
          measures: Array<{ name: string; duration: number; startTime: number }>;
          longtasks: Array<{ duration: number; startTime: number }>;
        };
      };
      const obs = w.__luciPerfObs!;
      const chunkDurations: number[] = [];
      let lastStart = obs.marks.find(m => m.name === 'luci:blink:start')?.startTime ?? 0;
      for (const m of obs.marks) {
        if (m.name.startsWith('luci:blink:chunk:')) {
          chunkDurations.push(Math.round((m.startTime - lastStart) * 10) / 10);
          lastStart = m.startTime;
        }
      }
      const pairWindows = (startName: string, endName: string): Array<{ phase: string; start: number; end: number }> => {
        const out: Array<{ phase: string; start: number; end: number }> = [];
        let openStart: number | null = null;
        for (const m of obs.marks) {
          if (m.name === startName) {
            openStart = m.startTime;
          } else if (m.name === endName && openStart !== null) {
            out.push({ phase: startName, start: openStart, end: m.startTime });
            openStart = null;
          }
        }
        return out;
      };
      const blinkWindows = [
        ...pairWindows('luci:blink:start', 'luci:blink:end'),
        ...pairWindows('luci:blink:mask:start', 'luci:blink:mask:end'),
        ...pairWindows('luci:blink:classify:start', 'luci:blink:classify:end'),
        ...pairWindows('luci:blink:peek:start', 'luci:blink:peek:end'),
        ...pairWindows('luci:blink:pack:start', 'luci:blink:pack:end')
      ];
      const overlappingBlinkLongtasks = obs.longtasks.filter(t =>
        t.duration > 50
        && blinkWindows.some(win => t.startTime + t.duration > win.start && t.startTime < win.end)
      );
      const totalMeasure = obs.measures.find(m => m.name === 'luci:blink:check')?.duration ?? 0;
      const rawBaseline = sessionStorage.getItem('luci.blink.rollingBaseline') ?? '';
      return {
        chunkCount: chunkDurations.length,
        chunkDurations,
        maxChunkMs: chunkDurations.length ? Math.max(...chunkDurations) : 0,
        firstChunkMs: chunkDurations[0] ?? 0,
        totalMs: Math.round(totalMeasure * 10) / 10,
        longtasks: obs.longtasks,
        blinkWindows,
        overlappingBlinkLongtasks,
        storageBytes: new TextEncoder().encode(rawBaseline).length,
        domElements: document.body.querySelectorAll('*').length
      };
    });

    console.log('PERF_5000', JSON.stringify({
      ...perfData,
      resolveCalls: resolveCalls.length
    }));

    expect(perfData.domElements).toBeGreaterThanOrEqual(4500);
    expect(perfData.blinkWindows.length).toBeGreaterThanOrEqual(4);
    expect(perfData.overlappingBlinkLongtasks).toEqual([]);
    expect(perfData.maxChunkMs).toBeLessThanOrEqual(50);
    expect(perfData.totalMs).toBeLessThanOrEqual(2000);
    // Owner-chain cache: at most a handful of /resolve calls across ~5,000 elements
    expect(resolveCalls.length).toBeLessThan(25);
  });

  it('2. records 0 compare cycles per minute on an idle carousel page', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups, query: '?carousel=1' });
    let quietContexts = 0;
    app.page.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith('/blink/context')) quietContexts += 1;
    });
    const comparesBefore = app.compares.length;
    await app.page.waitForTimeout(10_000);
    const comparesDuring = app.compares.length - comparesBefore;
    console.log('PERF_IDLE_CAROUSEL', JSON.stringify({ comparesDuring10s: comparesDuring, quietContextCalls10s: quietContexts }));
    expect(comparesDuring).toBe(0);
  });

  it('3. tracks heap and performance-entry growth across 50 agent turns', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups });
    const cdp = await app.ctx.newCDPSession(app.page);
    await cdp.send('Performance.enable');
    const readStats = async () => {
      const m = await cdp.send('Performance.getMetrics');
      const heap = m.metrics.find(x => x.name === 'JSHeapUsedSize')?.value ?? 0;
      const stats = await app.page.evaluate(() => {
        const all = performance.getEntries();
        const luciEntries = all.filter(e => e.name.startsWith('luci:blink:')).length;
        return { perfEntries: all.length, luciEntries };
      });
      return { heapBytes: heap, ...stats };
    };

    const samples: Array<{ turn: number; heapBytes: number; perfEntries: number; luciEntries: number }> = [];
    samples.push({ turn: 0, ...(await readStats()) });

    for (let turn = 1; turn <= 50; turn++) {
      const nextLabel = `Turn ${turn}`;
      const prevLabel = turn === 1 ? 'Go' : `Turn ${turn - 1}`;
      const prevCompares = app.compares.length;
      app.before('src/components/BadgeFlex.jsx', `t_${turn}`);
      app.save('src/components/BadgeFlex.jsx', `>${prevLabel}<`, `>${nextLabel}<`);
      await expect.poll(() => textOf(app.page, '#badge-btn'), { timeout: 10_000 }).toBe(nextLabel);
      app.after('src/components/BadgeFlex.jsx', `t_${turn}`);
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(prevCompares + 1);
      if (turn === 1 || turn === 10 || turn === 25 || turn === 50) {
        samples.push({ turn, ...(await readStats()) });
      }
    }

    console.log('PERF_50_TURNS', JSON.stringify(samples));
    expect(samples).toHaveLength(5);
    const turn25 = samples[3]!;
    const turn50 = samples[4]!;
    // Luci clears its own marks/measures every cycle and performance entries stop growing
    for (const s of samples) {
      expect(s.luciEntries).toBe(0);
    }
    expect(turn50.perfEntries).toBeLessThanOrEqual(turn25.perfEntries);
    // Heap stays bounded across 50 turns (no runaway leak)
    expect(turn50.heapBytes).toBeLessThan(samples[0]!.heapBytes * 3);
  });
});
