/// <reference lib="dom" />
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { extractProjectWidths, extractRuleWidths } from '../src/ui/specWatcher.js';
import { captureBundle, launch, serveSites } from './browser.js';

let browser: Browser;
let server: Awaited<ReturnType<typeof serveSites>>;
let bundle: string;

beforeAll(async () => {
  [browser, server, bundle] = await Promise.all([launch(), serveSites(), captureBundle()]);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe('On spec changed-component watcher (v0.7)', { timeout: 60_000 }, () => {
  it('extractProjectWidths uses baseline system breakpoints first, then component Responsive, else [375, 1440]', () => {
    expect(extractProjectWidths([])).toEqual([375, 1440]);
    expect(extractProjectWidths([
      {
        file: 'app.component.card.design.md',
        name: 'card',
        type: 'card',
        markdown: '---\nname: card\n---\n\n## Responsive\n| Part | Property | 480px | 1280px |\n'
      }
    ])).toEqual([480, 1280]);
    expect(extractProjectWidths([
      {
        file: 'app.component.card.design.md',
        name: 'card',
        type: 'card',
        markdown: '---\nname: card\n---\n\n## Responsive\n| Part | Property | 480px | 1280px |\n'
      },
      {
        file: 'project.system.spacing.design.md',
        name: 'project-spacing',
        type: 'spacing',
        markdown: '---\nname: project-spacing\n---\n\n## Responsive\n| Part | Property | 360px | 1200px |\n'
      }
    ])).toEqual([360, 1200]);

    expect(extractRuleWidths({
      file: 'figma-com.component.hero-card.design.md',
      name: 'hero-card',
      type: 'card',
      markdown: '---\nname: hero-card\n---\n\n## Responsive\n- Checked at 1440px (this width came from the Figma frame).\n'
    })).toEqual([1440]);
    expect(extractRuleWidths({
      file: 'app.component.button.design.md',
      name: 'button',
      type: 'button',
      markdown: '---\nname: button\n---\n'
    })).toEqual([375, 1440]);
    expect(extractRuleWidths({
      file: 'app.component.button.design.md',
      name: 'button',
      type: 'button',
      markdown: '---\nname: button\n---\n'
    }, [390, 1280])).toEqual([390, 1280]);

    // Captured rule table with pixel values inside cells (480px, 600px, 960px) and media query (768px):
    // reads ONLY table column widths (375, 1280), never cell values or media queries.
    const capturedWithTable = [
      '---',
      'name: card',
      '---',
      '',
      '## Responsive',
      '| Part | Property | 375px | 1280px |',
      '| --- | --- | --- | --- |',
      '| container | max-width | 480px | 600px |',
      '| container | width | 350px | 960px |',
      '',
      '- Media queries that style it: `@media (max-width: 768px)`, `(min-width: 1024px)`.',
      ''
    ].join('\n');
    expect(extractRuleWidths({
      file: 'app.component.card.design.md',
      name: 'card',
      type: 'card',
      markdown: capturedWithTable
    })).toEqual([375, 1280]);

    // Figma frame note + media query line reads ONLY the Figma frame width
    expect(extractRuleWidths({
      file: 'figma-com.component.hero-card.design.md',
      name: 'hero-card',
      type: 'card',
      markdown: '---\nname: hero-card\n---\n\n## Responsive\n- Checked at 1440px (this width came from the Figma frame).\n- Media queries that style it: `(max-width: 768px)`.\n'
    })).toEqual([1440]);
  });

  it('detects drift, re-checks changed components on DOM edit under 2s, and never guesses on ambiguous rules', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${server.origin}/check/`);
    await page.addScriptTag({ content: bundle });

    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const designEl = document.querySelector('#design') as HTMLElement;
      const builtEl = document.querySelector('#built') as HTMLElement;
      const ruleMd = await api.captureElementRuleMarkdown(designEl, document);

      const events: { count: number; state: string; elapsedMs: number }[] = [];
      let t0 = performance.now();
      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 200,
        loadRules: async () => [{
          file: 'check.component.primary-button.design.md',
          name: 'primary-button',
          type: 'button',
          selector: '#built',
          markdown: ruleMd
        }],
        onVerdicts: () => {
          const builtV = watcher.verdictForElement(builtEl);
          if (builtV) events.push({ count: events.length + 1, state: builtV.state, elapsedMs: Math.round(performance.now() - t0) });
        }
      });

      const initialList = await watcher.run({ forceAll: true });
      const initialBuilt = watcher.verdictForElement(builtEl);
      // Untouched page elements without a matching rule must NOT spam "No rule" on initial/forceAll runs
      const initialAllCount = initialList.length;

      // Wait longer than 2x debounceMs to confirm Luci's own state-probing mutations do not loop
      await new Promise(r => setTimeout(r, 500));
      const eventsBeforeRealEdit = events.length;

      // Now simulate a real CSS edit fixing the 3 differences using the page's tokens
      t0 = performance.now();
      const fixStyle = document.createElement('style');
      fixStyle.textContent = `
        #built {
          border-radius: var(--radius) !important;
          background-color: var(--brand) !important;
        }
        #built:hover {
          background-color: #0353e9 !important;
        }
      `;
      document.head.appendChild(fixStyle);

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && events.length < 2) {
        await new Promise(r => setTimeout(r, 40));
      }
      const afterEdit = watcher.verdictForElement(builtEl);
      watcher.stop();

      // Ambiguous test: two rules of type "button" with no matching selector -> No rule
      const ambWatcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [
          { file: 'a.component.btn-a.design.md', name: 'btn-a', type: 'button', markdown: ruleMd.replace(/^selector:.*$/m, 'selector: .nonexistent-a') },
          { file: 'b.component.btn-b.design.md', name: 'btn-b', type: 'button', markdown: ruleMd.replace(/^selector:.*$/m, 'selector: .nonexistent-b') }
        ],
        onVerdicts: () => {}
      });
      const amb = await ambWatcher.run({ forceAll: true });
      ambWatcher.stop();

      return {
        initialState: initialBuilt?.state,
        initialDiffs: initialBuilt?.differences.length ?? 0,
        initialAllCount,
        eventsBeforeRealEdit,
        afterEditState: afterEdit?.state,
        secondEventMs: events[events.length - 1]?.elapsedMs ?? 9999,
        ambiguousStates: amb.map((v: { state: string }) => v.state)
      };
    });

    await context.close();

    expect(result.initialState).toBe('drift');
    expect(result.initialDiffs).toBeGreaterThan(0);
    expect(result.initialAllCount).toBe(1);
    expect(result.eventsBeforeRealEdit).toBe(1);
    expect(result.afterEditState).toBe('on-spec');
    expect(result.secondEventMs).toBeLessThan(2000);
    expect(result.ambiguousStates.every((s: string) => s === 'no-rule')).toBe(true);
  });

  it('gate B2: a finished check renews the check time of all drift on the page, also when nothing changed', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${server.origin}/check/`);
    await page.addScriptTag({ content: bundle });

    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const markdown = await api.captureElementRuleMarkdown(document.querySelector('#design'), document);
      const rule = (selector: string) => ({
        file: `check.component.${selector.slice(1)}.design.md`, name: selector.slice(1), type: 'button', selector, markdown
      });
      const posted: { selector: string; state: string; checkedAt: string }[][] = [];
      const watcher = api.startSpecWatcher({
        doc: document,
        loadRules: async () => [rule('#built'), rule('#design')],
        onVerdicts: (verdicts: { selector: string; state: string; checkedAt: string }[]) => {
          posted.push(verdicts.map(({ selector, state, checkedAt }) => ({ selector, state, checkedAt })));
        }
      });
      await watcher.run();
      const secondStartedAt = new Date().toISOString();
      await watcher.run();
      watcher.stop();
      return { posted, secondStartedAt };
    });
    await context.close();

    // The On spec gate leaves out drift that is older than the last edit: on the checked page there is none
    const second = result.posted[1]!;
    const drift = second.filter(v => v.state === 'drift');
    expect(drift.map(v => v.selector)).toEqual(['#built']);
    expect(drift.every(v => v.checkedAt >= result.secondStartedAt)).toBe(true);
    expect(second.find(v => v.selector === '#design')?.state).toBe('on-spec');
  });

  /** A page with rules for #built (drifts) and #design (matches), and a log of everything the watcher reports. */
  async function watchedPage(init?: () => void) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    if (init) await context.addInitScript(init);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${server.origin}/check/`);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const markdown = await w.LuciCapture.captureElementRuleMarkdown(document.querySelector('#design'), document);
      const rule = (selector: string) => ({
        file: `check.component.${selector.slice(1)}.design.md`, name: selector.slice(1), type: 'button', selector, markdown
      });
      w.reports = [];
      w.records = null;
      w.start = (selectors: string[], options = {}) => {
        w.watcher = w.LuciCapture.startSpecWatcher({
          doc: document,
          debounceMs: 100,
          loadRules: async () => { w.checks = (w.checks ?? 0) + 1; return selectors.map(rule); },
          onVerdicts: (verdicts: { selector: string; state: string; checkedAt: string }[], _w: number[], meta?: { lastCheckedAt?: string; replace?: boolean }) => {
            w.reports.push({
              kind: 'verdicts', at: Date.parse(meta?.lastCheckedAt ?? ''), replace: Boolean(meta?.replace),
              states: Object.fromEntries(verdicts.map(v => [v.selector, v.state])),
              verdictTimes: verdicts.map(v => Date.parse(v.checkedAt))
            });
          },
          onChecked: (at: string) => w.reports.push({ kind: 'checked', at: Date.parse(at) }),
          getEditRecords: async () => (w.records ? { serverNow: Date.now(), records: w.records } : null),
          recordPollMs: 50,
          ...options
        });
        return w.watcher;
      };
      w.until = async (ready: () => boolean, ms = 6000) => {
        const deadline = Date.now() + ms;
        while (!ready() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
        return ready();
      };
    });
    return { context, page };
  }

  it('On spec A6: a check finishes when the page draws no frames', async () => {
    // What a hidden tab does: the callback is taken and never called
    const { context, page } = await watchedPage(() => { window.requestAnimationFrame = () => 0; });
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const finished = await Promise.race([
        w.start(['#built']).run().then(() => true),
        new Promise(r => setTimeout(() => r(false), 5000))
      ]);
      const verdict = w.watcher.verdictForElement(document.querySelector('#built'));
      w.watcher.stop();
      return { finished, state: verdict?.state, widths: verdict?.widthsChecked };
    });
    await context.close();
    expect(result).toEqual({ finished: true, state: 'drift', widths: [375, 1440] });
  });

  it('On spec A6: a hidden page doesn\'t wait for the timers the browser holds back', async () => {
    const { context, page } = await watchedPage(() => {
      window.requestAnimationFrame = () => 0;
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
      // The timer that stands in for frames never comes
      const setTimer = window.setTimeout.bind(window);
      window.setTimeout = ((fn: () => void, ms?: number) => (ms === 250 ? 0 : setTimer(fn, ms))) as typeof window.setTimeout;
    });
    const finished = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const done = await Promise.race([
        w.start(['#built']).run().then(() => true),
        new Promise(r => setTimeout(() => r(false), 5000))
      ]);
      w.watcher.stop();
      return done;
    });
    await context.close();
    expect(finished).toBe(true);
  });

  it('On spec A6: a page change during a check causes one more check', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      // The agent's edit reaches the page while the check loads its hidden frame
      const onFrame = new MutationObserver(list => {
        if (!list.some(m => Array.from(m.addedNodes).some(n => (n as Element).tagName === 'IFRAME'))) return;
        onFrame.disconnect();
        setTimeout(() => {
          const style = document.createElement('style');
          style.textContent = '#built { border-radius: var(--radius) !important; background-color: var(--brand) !important; } #built:hover { background-color: #0353e9 !important; }';
          document.head.appendChild(style);
        }, 0);
      });
      onFrame.observe(document.body, { childList: true });
      await w.start(['#built']).run();
      const afterFirst = w.checks;
      await w.until(() => w.checks > afterFirst && w.reports.length > 1, 3000);
      await new Promise(r => setTimeout(r, 800));
      w.watcher.stop();
      return { afterFirst, checks: w.checks, state: w.watcher.verdictForElement(document.querySelector('#built'))?.state };
    });
    await context.close();
    expect(result).toEqual({ afterFirst: 1, checks: 2, state: 'on-spec' });
  });

  it('On spec A6: a page that answers every check with a change is checked once more, not forever', async () => {
    const { context, page } = await watchedPage();
    const checks = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      // Luci sets `disabled` on the button for a moment to read that state; this page writes text whenever it does
      const log = document.body.appendChild(document.createElement('p'));
      new MutationObserver(() => { log.textContent = `${Number(log.textContent || 0) + 1}`; })
        .observe(document.querySelector('#built')!, { attributes: true, attributeFilter: ['disabled'] });
      await w.start(['#built']).run();
      await new Promise(r => setTimeout(r, 2500));
      w.watcher.stop();
      return w.checks;
    });
    await context.close();
    expect(checks).toBe(2);
  });

  it('On spec A6: every finished check reports when it started, also one that changed nothing', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const spans: [number, number][] = [];
      const run = async () => { const from = Date.now(); await w.watcher.run(); spans.push([from, Date.now()]); };
      w.start(['#design']);
      await run();
      await new Promise(r => setTimeout(r, 30));
      await run();
      w.watcher.stop();

      // The time is from before the page is read: a slow hidden frame comes after it
      const loadFrame = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!;
      let frameAt = 0;
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', { ...loadFrame, set(v) { frameAt = Date.now(); setTimeout(() => loadFrame.set!.call(this, v), 300); } });
      w.start(['#built']);
      await run();
      w.watcher.stop();
      return { reports: w.reports, spans, frameAt };
    });
    await context.close();
    expect(result.reports.map((r: { kind: string }) => r.kind)).toEqual(['verdicts', 'checked', 'verdicts']);
    result.reports.forEach((r: { at: number }, i: number) => {
      expect(r.at).toBeGreaterThanOrEqual(result.spans[i]![0]);
      expect(r.at).toBeLessThanOrEqual(result.spans[i]![1]);
    });
    expect(result.reports[2].at).toBeLessThanOrEqual(result.frameAt);
    expect(result.reports[2].verdictTimes).toEqual([result.reports[2].at]);
  });

  it('On spec A6: an edit with no hot reload is checked after 2 seconds, and no earlier check counts for it', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      const before = w.reports.length;
      const editAt = Date.now();
      w.records = [{ phase: 'post', file: 'server.js', agent: 'claude', serverAt: editAt }];
      // A page change of its own right after the edit: checked, but the edit may not be on the page yet
      document.body.appendChild(document.createElement('p')).textContent = 'tick';
      await w.until(() => w.reports.some((r: { at: number }) => r.at >= editAt));
      const settled = w.checks;
      await new Promise(r => setTimeout(r, 600));
      w.watcher.stop();
      return { editAt, times: w.reports.slice(before).map((r: { at: number }) => r.at), verdictTimes: w.reports.at(-1).verdictTimes, extra: w.checks - settled };
    });
    await context.close();
    expect(result.times.length).toBeGreaterThanOrEqual(2);
    expect(result.times.slice(0, -1).every((t: number) => t < result.editAt)).toBe(true);
    const last = result.times.at(-1)!;
    expect(last - result.editAt).toBeGreaterThanOrEqual(2000);
    expect(last - result.editAt).toBeLessThan(3000);
    // The gate goes by each drift's own time too
    expect(result.verdictTimes).toEqual([last]);
    expect(result.extra).toBe(0);
  });

  it('On spec A6: a check counts for an edit once its file was hot reloaded', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      // The hook's record arrives, then the changed file is asked for again with ?t=, as Vite does it
      const preAt = Date.now();
      await new Promise(r => setTimeout(r, 300));
      const editAt = Date.now();
      setTimeout(() => void fetch(`${location.origin}/check/index.html?t=${editAt}`), 50);
      w.records = [
        { phase: 'pre', file: 'check/index.html', agent: 'claude', toolUseId: 'a', serverAt: preAt },
        { phase: 'post', file: 'check/index.html', agent: 'claude', toolUseId: 'a', serverAt: editAt }
      ];
      await w.until(() => w.reports.some((r: { at: number }) => r.at >= editAt));
      const first = w.reports.find((r: { at: number }) => r.at >= editAt)?.at;

      // The next edit of the same file is not covered by the earlier reload
      const nextAt = Date.now();
      w.records = [...w.records,
        { phase: 'pre', file: 'check/index.html', agent: 'claude', toolUseId: 'b', serverAt: nextAt - 1 },
        { phase: 'post', file: 'check/index.html', agent: 'claude', toolUseId: 'b', serverAt: nextAt }
      ];
      await w.until(() => w.reports.some((r: { at: number }) => r.at >= nextAt));
      const second = w.reports.find((r: { at: number }) => r.at >= nextAt)?.at;
      w.watcher.stop();
      return { firstAfter: first - editAt, secondAfter: second - nextAt };
    });
    await context.close();
    expect(result.firstAfter).toBeLessThan(1000);
    expect(result.secondAfter).toBeGreaterThanOrEqual(2000);
  });

  it('wave 2 check 1b: a reload between the start of an edit and its end doesn\'t show the edit', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      const preAt = Date.now();
      // The reload of an earlier edit arrives late, after this edit began and before it was written
      await fetch(`${location.origin}/check/index.html?t=${preAt}`).then(r => r.text());
      await new Promise(r => setTimeout(r, 300));
      const editAt = Date.now();
      w.records = [
        { phase: 'pre', file: 'check/index.html', agent: 'claude', toolUseId: 'a', serverAt: preAt },
        { phase: 'post', file: 'check/index.html', agent: 'claude', toolUseId: 'a', serverAt: editAt }
      ];
      await w.until(() => w.reports.some((r: { at: number }) => r.at >= editAt));
      w.watcher.stop();
      return w.reports.find((r: { at: number }) => r.at >= editAt)?.at - editAt;
    });
    await context.close();
    expect(result).toBeGreaterThanOrEqual(2000);
    expect(result).toBeLessThan(3000);
  });

  it('a hot reload after the file was written shows the edit, also when the edit\'s record comes later', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      const reload = () => fetch(`${location.origin}/check/index.html?t=${Date.now()}`).then(r => r.text());
      const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
      const counted = async (writtenAt: number, id: string) => {
        const editAt = Date.now();
        w.records = [...w.records, { phase: 'post', file: 'check/index.html', agent: 'claude', toolUseId: id, serverAt: editAt, writtenAt }];
        await w.until(() => w.reports.some((r: { at: number }) => r.at >= editAt));
        return w.reports.find((r: { at: number }) => r.at >= editAt)?.at - editAt;
      };
      // Written, hot reloaded, recorded: a fast dev server
      const first = Date.now();
      await wait(20);
      await reload();
      await wait(300);
      const fast = await counted(first, 'a');
      // Hot reloaded by an earlier edit, then written and recorded
      await reload();
      await wait(300);
      const early = await counted(Date.now(), 'b');
      w.watcher.stop();
      return { fast, early };
    });
    await context.close();
    expect(result.fast).toBeLessThan(1000);
    expect(result.early).toBeGreaterThanOrEqual(2000);
  });

  it('wave 3 A11: a hot reload asked for before the file was written doesn\'t show the edit, also when it arrives after it', async () => {
    const { context, page } = await watchedPage();
    await page.route(/check\/index\.html\?t=/, async route => {
      await new Promise(resolve => setTimeout(resolve, 400));
      await route.continue();
    });
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
      const counted = async (record: object) => {
        const editAt = Date.now();
        w.records = [...w.records, { phase: 'post', file: 'check/index.html', agent: 'claude', serverAt: editAt, ...record }];
        await w.until(() => w.reports.some((r: { at: number }) => r.at >= editAt));
        return w.reports.find((r: { at: number }) => r.at >= editAt)?.at - editAt;
      };
      // Asked for by an earlier edit: its answer has the file as it was then
      const reload = fetch(`${location.origin}/check/index.html?t=1`).then(r => r.text());
      await wait(150);
      const writtenAt = Date.now();
      await reload;
      const early = await counted({ writtenAt, toolUseId: 'a' });
      // A file time later than its record says nothing: the reload after the record shows the edit
      const next = counted({ writtenAt: Date.now() + 3_600_000, toolUseId: 'b' });
      await wait(20);
      await fetch(`${location.origin}/check/index.html?t=2`).then(r => r.text());
      const ahead = await next;
      w.watcher.stop();
      return { early, ahead };
    });
    await context.close();
    expect(result.early).toBeGreaterThanOrEqual(2000);
    expect(result.ahead).toBeLessThan(1500);
  });

  /** A page that just reloaded for an edit, with drift saved for #built, which isn't on the page yet. */
  async function reloadedPage(how: { tracked: boolean; back?: number }) {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async how => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const editAt = Math.floor(performance.timeOrigin) - 50;
      if (how.tracked) w.records = [{ phase: 'post', file: 'src/Card.jsx', agent: 'claude', serverAt: editAt }];
      const built = document.querySelector('#built')!;
      const place = document.createComment('');
      built.replaceWith(place);
      const saved = [{
        id: '#built::/check/', name: 'built', page: location.href, selector: '#built', ruleFile: '.luci/design/check.component.built.design.md',
        state: 'drift', checkedAt: new Date(editAt - 60_000).toISOString(), widthsChecked: [1440], matches: 1, differences: [], fixRounds: 0, needsHuman: false
      }];
      const loadedAt = performance.timeOrigin + (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).loadEventEnd;
      const startedAt = Date.now();
      w.start(['#built', '#design'], {
        hotReloadWaitMs: 3000,
        existingVerdicts: () => saved
      });
      void w.watcher.run();
      if (how.back !== undefined) setTimeout(() => place.replaceWith(built), how.back);
      const counted = () => w.reports.find((r: { at: number }) => r.at >= editAt);
      await w.until(() => counted());
      const at = Date.now();
      // Without `replace` the server keeps what isn't sent
      const removed = () => w.reports.find((r: { states?: object; replace?: boolean }) => r.replace && r.states && !('#built' in r.states));
      const answer = {
        sinceStart: at - startedAt, sinceLoad: at - loadedAt, checks: w.checks,
        state: counted()?.states?.['#built'], removedBefore: w.reports.indexOf(removed()) >= 0 && w.reports.indexOf(removed()) < w.reports.indexOf(counted())
      };
      await w.until(() => removed(), 500);
      w.watcher.stop();
      return { ...answer, removed: Boolean(removed()) };
    }, how);
    await context.close();
    return result;
  }

  it('wave 3 A2: after a page load a missing component doesn\'t count as gone at once, so its late content is checked', async () => {
    const late = await reloadedPage({ tracked: true, back: 900 });
    expect(late.sinceStart).toBeGreaterThan(900);
    expect(late.sinceStart).toBeLessThan(2500);
    expect(late).toMatchObject({ state: 'drift', removed: false });
  });

  it('wave 3 A2: a component that stays away counts as gone after the wait, with no check in between', async () => {
    const gone = await reloadedPage({ tracked: true });
    expect(gone.sinceLoad).toBeGreaterThanOrEqual(3000);
    expect(gone.sinceLoad).toBeLessThan(4500);
    expect(gone).toMatchObject({ state: undefined, removedBefore: false, removed: true });
    expect(gone.checks).toBeLessThanOrEqual(3);
  });

  it('wave 3 A2: without edit tracking the On spec stop decides at once, so a missing component is gone at once', async () => {
    const untracked = await reloadedPage({ tracked: false });
    expect(untracked.sinceStart).toBeLessThan(1000);
    expect(untracked).toMatchObject({ removed: true });
  });

  it('wave 2 check 1a: a page sends only the results of its own screen', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const sent: { ids: string[]; page?: string; replace?: boolean; times: number[] }[] = [];
      const base = {
        name: 'Card', page: '/other/', state: 'on-spec', checkedAt: '2026-11-29T12:00:00.000Z',
        widthsChecked: [1440], matches: 1, differences: [], fixRounds: 0, needsHuman: false
      };
      const startedAt = Date.now();
      await w.start(['#built'], {
        existingVerdicts: () => [
          { ...base, id: '.card::/other/', selector: '.card', ruleFile: '.luci/design/card.design.md' },
          // Its rule file was removed: this page's own row turns into "No rule"
          { ...base, id: '#design::/check/', page: '/check/', selector: '#design', ruleFile: '.luci/design/gone.design.md', state: 'drift' }
        ],
        onVerdicts: (verdicts: { id: string; checkedAt: string }[], _w: number[], meta: { page?: string; replace?: boolean }) => {
          sent.push({ ids: verdicts.map(v => v.id), times: verdicts.map(v => Date.parse(v.checkedAt) - startedAt), ...meta });
        }
      }).run();
      w.watcher.stop();
      return sent;
    });
    await context.close();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ page: '/check/', replace: true });
    expect(result[0]!.ids.sort()).toEqual(['#built::/check/', '#design::/check/']);
    // The changed row counts from this check too, so the older saved one can't win over it
    expect(result[0]!.times.every(t => t >= 0)).toBe(true);
  });

  it('a newer saved drift is checked again on a page that still has its own older result', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      let saved: unknown[] = [];
      let last: { id: string; state: string; checkedAt: string }[] = [];
      let checking = false;
      w.start(['#design'], {
        onChecking: (on: boolean) => { checking = on; },
        existingVerdicts: () => saved,
        onVerdicts: (verdicts: typeof last) => { last = verdicts; w.reports.push({ kind: 'results' }); }
      });
      const results = () => w.reports.filter((r: { kind: string }) => r.kind === 'results').length;
      await w.watcher.run();
      const own = last.find(v => v.id === '#design::/check/')!;
      const tick = async () => {
        const before = w.checks;
        document.body.appendChild(document.createElement('p')).textContent = 'tick';
        // The whole check, not only its start: `run` answers at once while another one is under way
        await w.until(() => w.checks > before && !checking);
        await w.watcher.run();
        await w.until(() => !checking);
        return results();
      };
      const after = (ms: number, state: string) => [{ ...own, state, checkedAt: new Date(Date.parse(own.checkedAt) + ms).toISOString() }];
      const first = results();
      // Older than this page's result, or on spec too: nothing to look at again
      saved = after(-1000, 'drift');
      const older = await tick() - first;
      saved = after(1, 'on-spec');
      const onSpec = await tick() - first;
      // Another tab saved a drift after it: look again and answer it
      saved = after(1, 'drift');
      const newer = await tick() - first;
      const answer = last.find(v => v.id === own.id)!;
      w.watcher.stop();
      return { own: own.state, older, onSpec, newer, answer: answer.state, later: Date.parse(answer.checkedAt) > Date.parse(own.checkedAt) + 1 };
    });
    await context.close();
    expect(result).toMatchObject({ own: 'on-spec', older: 0, onSpec: 0, answer: 'on-spec', later: true });
    expect(result.newer).toBeGreaterThan(0);
  });

  it('On spec A6: an edit to a text file doesn\'t hold a check back', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      w.records = [];
      await w.start(['#built']).run();
      const editAt = Date.now();
      w.records = [{ phase: 'post', file: 'README.md', agent: 'claude', serverAt: editAt }];
      await new Promise(r => setTimeout(r, 100));
      const before = w.reports.length;
      document.body.appendChild(document.createElement('p')).textContent = 'tick';
      await w.until(() => w.reports.length > before, 3000);
      const after = w.reports.at(-1).at - editAt;
      const checks = w.checks;
      await new Promise(r => setTimeout(r, 2500));
      w.watcher.stop();
      return { after, extra: w.checks - checks };
    });
    await context.close();
    // The check counts from its own start, and the text file asks for none of its own
    expect(result.after).toBeGreaterThan(0);
    expect(result.after).toBeLessThan(1500);
    expect(result.extra).toBe(0);
  });

  it('On spec A6: a check counts for no edit while the list of edits is not known', async () => {
    const { context, page } = await watchedPage();
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      const list = (...posts: number[]) => ({
        serverNow: Date.now(), records: posts.map(serverAt => ({ phase: 'post', file: 'server.js', agent: 'claude', serverAt }))
      });
      const change = () => { document.body.appendChild(document.createElement('p')).textContent = 'tick'; };
      let answer: () => unknown = () => undefined;
      const start = () => { w.reports.length = 0; return w.start(['#built'], { getEditRecords: async () => answer() }); };
      const newest = () => Math.max(...w.reports.map((r: { at: number }) => r.at));

      // Right after a page load Luci doesn't know yet if edit tracking is on
      await start().run();
      const unknown = newest();
      answer = () => null;
      change();
      const known = await w.until(() => newest() > 0, 3000);
      w.watcher.stop();

      // Then the list can't be read: a failed request, or the server's empty list
      const uncounted: number[] = [];
      for (const broken of [() => { throw new Error('offline'); }, () => list()]) {
        const old = Date.now() - 5000;
        answer = () => list(old);
        await start().run();
        await new Promise(r => setTimeout(r, 300));
        answer = broken;
        await new Promise(r => setTimeout(r, 60));
        const editAt = Date.now();
        const before = w.reports.length;
        change();
        await w.until(() => w.reports.length > before, 3000);
        uncounted.push(newest() - editAt);
        answer = () => list(old, editAt);
        await w.until(() => newest() >= editAt);
        uncounted.push(newest() - editAt);
        w.watcher.stop();
      }
      return { unknown, known, uncounted };
    });
    await context.close();
    expect(result.unknown).toBe(0);
    expect(result.known).toBe(true);
    const [offline, offlineLater, empty, emptyLater] = result.uncounted;
    expect(offline).toBeLessThan(0);
    expect(empty).toBeLessThan(0);
    // Read again: the same edit counts by the normal rule
    expect(offlineLater).toBeGreaterThanOrEqual(2000);
    expect(emptyLater).toBeGreaterThanOrEqual(2000);
  });

  it('displayNameForElement uses clean landmark, aria-label, and heading names instead of concatenated child text', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <header><a href="/">Luci</a><nav aria-label="Main navigation"><a>Devtool</a><a>Docs</a></nav><button>Get started</button></header>
      <a class="card"><h3>On spec &amp; agent gate</h3><p>Long body description here</p><span>See On spec</span></a>
      <article id="react-metric"><h3>99.9%</h3><p>Uptime this quarter</p></article>
      <article id="attr-card" data-component="PricingCard"><h3>Pro</h3><p>$29/mo</p></article>
      <div id="intro-content"><h2>Trusted by teams</h2><p>Built cleanly.</p></div>
      <div id="bare-div"></div>
      <aside><p>Studio hours and the kiln schedule</p></aside>
      <footer><p>Get local-first design control experience</p><a>Privacy</a></footer>
    `);
    await page.addScriptTag({ content: bundle });
    const names = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      function MetricCard() {}
      const reactMetric = document.querySelector('#react-metric')!;
      (reactMetric as unknown as Record<string, unknown>).__reactFiber$test = {
        type: 'article',
        return: { type: MetricCard, return: null }
      };
      const live = api.liveSnapshot(document);
      const forSel = (sel: string, ruleName: string | null = null, figmaComp: string | null = null) => {
        const el = document.querySelector(sel)!;
        const entry = live.entryFor(el);
        return api.displayNameForElement(el, entry, ruleName, figmaComp);
      };
      return {
        header: forSel('header'),
        nav: forSel('nav'),
        card: forSel('a.card'),
        reactMetric: forSel('#react-metric'),
        reactMetricWithRuleSlug: forSel('#react-metric', 'metric-card', 'MetricCard'),
        attrCard: forSel('#attr-card', 'pricing-card'),
        introRuleOverSelector: forSel('#intro-content', 'intro-content', 'section > div > div:nth-of-type(1)'),
        bareFallbackSelector: forSel('#bare-div'),
        aside: forSel('aside'),
        footer: forSel('footer')
      };
    });
    await context.close();
    expect(names).toEqual({
      header: 'Header',
      nav: 'Main navigation',
      card: 'On spec & agent gate',
      reactMetric: 'MetricCard',
      reactMetricWithRuleSlug: 'MetricCard',
      attrCard: 'PricingCard',
      introRuleOverSelector: 'intro-content',
      bareFallbackSelector: '#bare-div',
      aside: 'Sidebar',
      footer: 'Footer'
    });
  });

  it('handles Figma rules: Figma component binding, No rule when orphaned/unmatched/waiting-for-build, skips width/height & Variants, omits unconfirmed tokens, and cites Figma rule/token on drift', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <article id="card-built" data-component="StatCard" style="width: 640px; height: 220px; padding: 16px; border-radius: 12px;">
        <span>Metric</span>
      </article>
      <article id="orphan-built" style="width: 320px; padding: 24px;">Orphan</article>
    `);
    await page.addScriptTag({ content: bundle });

    const figmaRuleMd = `---
name: stat-card
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
- --spacing-4: 24px

## Anatomy
- container — div: width 320px, height 180px, padding 24px (\`--spacing-4\`), border-radius 12px

## Variants
- variant=compact: padding 12px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;
    const orphanRuleMd = figmaRuleMd.replace('name: stat-card', 'name: orphan-card');

    const res = await page.evaluate(async ([matchedMd, orphanMd]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const cardEl = document.querySelector('#card-built')!;
      const orphanEl = document.querySelector('#orphan-built')!;

      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [
          {
            file: 'figma-com.component.stat-card.design.md',
            name: 'stat-card',
            type: 'card',
            origin: 'figma',
            figmaStatus: 'matched',
            figmaSelector: '#card-built',
            figmaComponent: 'StatCard',
            unconfirmedTokens: ['--unconfirmed-pad'],
            markdown: matchedMd.replace('--spacing-4', '--spacing-4 --unconfirmed-pad')
          },
          {
            file: 'figma-com.component.orphan-card.design.md',
            name: 'orphan-card',
            type: 'card',
            origin: 'figma',
            figmaStatus: 'orphaned',
            figmaSelector: '#orphan-built',
            markdown: orphanMd
          },
          {
            file: 'figma-com.component.waiting-card.design.md',
            name: 'waiting-card',
            type: 'card',
            origin: 'figma',
            figmaStatus: 'waiting-for-build',
            figmaSelector: '#orphan-built',
            markdown: orphanMd
          }
        ],
        onVerdicts: () => {}
      });

      const list = await watcher.run({ forceAll: true });
      const cardVerdict = watcher.verdictForElement(cardEl);
      const orphanVerdict = watcher.verdictForElement(orphanEl);
      watcher.stop();
      return { list, cardVerdict, orphanVerdict };
    }, [figmaRuleMd, orphanRuleMd] as const);

    await context.close();

    expect(res.cardVerdict?.state).toBe('drift');
    expect(res.cardVerdict?.ruleFile).toBe('.luci/design/figma-com.component.stat-card.design.md');
    // width and height from Figma FIXED dimensions are NOT flagged
    expect(res.cardVerdict?.differences.some((d: { property: string }) => d.property === 'width' || d.property === 'height')).toBe(false);
    // padding drift cites the Figma rule file & omits unconfirmed tokens
    const padDiff = res.cardVerdict?.differences.find((d: { property: string }) => d.property === 'padding');
    expect(padDiff?.comment).toContain('figma-com.component.stat-card.design.md');
    expect(padDiff?.comment).not.toContain('--unconfirmed-pad');
    // orphaned and waiting-for-build never bind -> No rule (not even emitted as drift/on-spec)
    expect(res.orphanVerdict).toBeNull();
  });

  it('specWatcher: uses only the nearest owning component name (button inside StatCard never gets StatCard rule; StatCard inside Dashboard matches StatCard)', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <section id="dash" style="padding: 32px;">
        <article id="stat-card" style="width: 320px; border: 1px solid #ccc; padding: 16px;">
          <button id="inner-btn" type="button" style="padding: 8px;">Save</button>
          <button id="nested-comp-btn" type="button" style="padding: 8px;">Cancel</button>
        </article>
      </section>
    `);
    await page.addScriptTag({ content: bundle });

    const ruleTemplate = `---
name: stat-card
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
- --spacing-4: 24px

## Anatomy
- container — div: width 320px, height 180px, padding 24px (\`--spacing-4\`), border-radius 12px

## Variants
- variant=compact: padding 12px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    const res = await page.evaluate(async ([statMd, dashMd]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const dashEl = document.querySelector('#dash')!;
      const cardEl = document.querySelector('#stat-card')!;
      const innerBtnEl = document.querySelector('#inner-btn')!;
      const nestedBtnEl = document.querySelector('#nested-comp-btn')!;

      const dashFiber = { type: function Dashboard() {}, return: null };
      const dashHostFiber = { type: 'section', return: dashFiber };
      const statFiber = { type: function StatCard() {}, return: dashHostFiber };
      const statHostFiber = { type: 'article', return: statFiber };
      const innerBtnFiber = { type: 'button', return: statHostFiber };
      const buttonCompFiber = { type: function IconButton() {}, return: statHostFiber };
      const nestedBtnHostFiber = { type: 'button', return: buttonCompFiber };

      (dashEl as unknown as Record<string, unknown>).__reactFiber$test = dashHostFiber;
      (cardEl as unknown as Record<string, unknown>).__reactFiber$test = statHostFiber;
      (innerBtnEl as unknown as Record<string, unknown>).__reactFiber$test = innerBtnFiber;
      (nestedBtnEl as unknown as Record<string, unknown>).__reactFiber$test = nestedBtnHostFiber;

      const rules = [
        {
          file: 'figma-com.component.dashboard.design.md',
          name: 'dashboard',
          type: 'section',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          figmaSelector: '#dash',
          figmaComponent: 'Dashboard',
          markdown: dashMd
        },
        {
          file: 'figma-com.component.stat-card.design.md',
          name: 'stat-card',
          type: 'card',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          figmaComponent: 'StatCard',
          markdown: statMd
        }
      ];

      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => rules,
        onVerdicts: () => {}
      });

      await watcher.run({ forceAll: true });
      const dashVerdict = watcher.verdictForElement(dashEl);
      const cardVerdict = watcher.verdictForElement(cardEl);
      const innerBtnVerdict = watcher.verdictForElement(innerBtnEl);
      const nestedBtnVerdict = watcher.verdictForElement(nestedBtnEl);
      watcher.stop();

      const snap = api.liveSnapshot(document);
      const nestedDirect = api.matchRuleForElement(nestedBtnEl, snap.entryFor(nestedBtnEl), rules, new Map());
      const innerDirect = api.matchRuleForElement(innerBtnEl, snap.entryFor(innerBtnEl), rules, new Map());
      // Even without figmaSelector on Dashboard, StatCard inside Dashboard matches StatCard (not ambiguous/Dashboard)
      const rulesNoSel = rules.map(({ figmaSelector: _s, ...rest }) => rest);
      const cardDirect = api.matchRuleForElement(cardEl, snap.entryFor(cardEl), rulesNoSel, new Map());

      return {
        dashVerdict,
        cardVerdict,
        innerBtnVerdict,
        nestedBtnVerdict,
        innerDirectFile: innerDirect.rule?.file ?? null,
        nestedDirectFile: nestedDirect.rule?.file ?? null,
        cardDirectFile: cardDirect.rule?.file ?? null
      };
    }, [ruleTemplate, ruleTemplate.replace('name: stat-card', 'name: dashboard')] as const);

    await context.close();

    expect(res.dashVerdict?.ruleFile).toBe('.luci/design/figma-com.component.dashboard.design.md');
    expect(res.cardVerdict?.ruleFile).toBe('.luci/design/figma-com.component.stat-card.design.md');
    expect(res.innerBtnVerdict).toBeNull();
    expect(res.nestedBtnVerdict).toBeNull();
    expect(res.innerDirectFile).toBeNull();
    expect(res.nestedDirectFile).toBeNull();
    expect(res.cardDirectFile).toBe('figma-com.component.stat-card.design.md');
  });

  it('specWatcher: no longer treats a figma-com.* rule converted to origin: manual as a Figma rule', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <article id="manual-card" style="width: 320px; height: 180px; padding: 16px; border-radius: 12px;">
        <span>Metric</span>
      </article>
    `);
    await page.addScriptTag({ content: bundle });

    const manualMd = `---
name: manual-card
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
selector: "#manual-card"
captured: 2026-12-01
method: imported
origin: manual
---

## Tokens
- --spacing-4: 24px

## Anatomy
- container — div: width 320px, height 180px, padding 24px (\`--spacing-4\`), border-radius 12px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    const verdict = await page.evaluate(async (md) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const el = document.querySelector('#manual-card')!;
      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [{
          file: 'figma-com.component.manual-card.design.md',
          name: 'manual-card',
          type: 'card',
          markdown: md
        }],
        onVerdicts: () => {}
      });
      await watcher.run({ forceAll: true });
      const v = watcher.verdictForElement(el);
      watcher.stop();
      return v;
    }, manualMd);

    await context.close();

    expect(verdict?.state).toBe('drift');
    const padDiff = verdict?.differences.find((d: { property: string }) => d.property === 'padding');
    expect(padDiff).toBeDefined();
    expect(padDiff?.comment).not.toContain('Figma rule');
  });

  it('specWatcher checks at stated widths (375/1440 or design.md breakpoints), never the browser window width', async () => {
    const html = `<!doctype html><html><head><style>
      #mq-card {
        display: block;
        width: 320px;
        padding: 24px;
        background-color: rgb(255, 255, 255);
        color: rgb(17, 17, 17);
        border-radius: 12px;
      }
      /* Drifts ONLY at 1440px (not 1280px window width) and 375px (not 1280px) */
      @media (min-width: 1360px) {
        #mq-card { background-color: rgb(220, 38, 38); }
      }
      @media (max-width: 600px) {
        #mq-card { padding: 8px; }
      }
    </style></head><body>
      <article id="mq-card">Responsive Card</article>
    </body></html>`;

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const ruleBase = `---
name: mq-card
scope: component
type: card
source: http://127.0.0.1/
selector: "#mq-card"
captured: 2026-12-01
method: measured
---

## Tokens
- --surface: #ffffff

## Anatomy
- container — article: padding 24px, background-color #ffffff, color #111111, border-radius 12px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;
      // Case 1: browser window width is 1280px, no Responsive breakpoints -> checks [375, 1440], never 1280
      const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page1 = await ctx1.newPage();
      await page1.goto(`${origin}/`);
      await page1.addScriptTag({ content: bundle });
      const resDefault = await page1.evaluate(async (md) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const el = document.querySelector('#mq-card')!;
        let reportedWidths: number[] = [];
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          loadRules: async () => [{ file: 'test.component.mq-card.design.md', name: 'mq-card', type: 'card', selector: '#mq-card', markdown: md }],
          onVerdicts: (_v: unknown, widths: number[]) => { reportedWidths = widths; }
        });
        await watcher.run({ forceAll: true });
        const verdict = watcher.verdictForElement(el);
        watcher.stop();
        return { verdict, reportedWidths };
      }, ruleBase);
      await ctx1.close();

      expect(resDefault.reportedWidths).toEqual([375, 1440]);
      expect(resDefault.verdict?.note).toBeUndefined();
      expect(resDefault.verdict?.widthsChecked).toEqual([375, 1440]);
      expect(resDefault.verdict?.widthsChecked).not.toContain(1280);
      expect(resDefault.verdict?.state).toBe('drift');
      expect(resDefault.verdict?.differences.some((d: { width?: number }) => d.width === 1280)).toBe(false);
      expect(resDefault.verdict?.differences.some((d: { property: string; width?: number }) => d.property === 'background-color' && d.width === 1440)).toBe(true);
      expect(resDefault.verdict?.differences.some((d: { property: string; width?: number }) => d.property === 'padding' && d.width === 375)).toBe(true);

      // Case 2: browser window width is 1024px, design.md states [480, 1280] -> checks [480, 1280], never 1024
      const customRule = `${ruleBase}\n## Responsive\n| Part | Property | 480px | 1280px |\n`;
      const ctx2 = await browser.newContext({ viewport: { width: 1024, height: 800 } });
      const page2 = await ctx2.newPage();
      await page2.goto(`${origin}/`);
      await page2.addScriptTag({ content: bundle });
      const resCustom = await page2.evaluate(async (md) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const el = document.querySelector('#mq-card')!;
        let reportedWidths: number[] = [];
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          loadRules: async () => [{ file: 'test.component.mq-card.design.md', name: 'mq-card', type: 'card', selector: '#mq-card', markdown: md }],
          onVerdicts: (_v: unknown, widths: number[]) => { reportedWidths = widths; }
        });
        await watcher.run({ forceAll: true });
        const verdict = watcher.verdictForElement(el);
        watcher.stop();
        return { verdict, reportedWidths };
      }, customRule);
      await ctx2.close();

      expect(resCustom.reportedWidths).toEqual([480, 1280]);
      expect(resCustom.verdict?.widthsChecked).toEqual([480, 1280]);
      expect(resCustom.verdict?.widthsChecked).not.toContain(1024);
      expect(resCustom.verdict?.differences.some((d: { property: string; width?: number }) => d.property === 'padding' && d.width === 480)).toBe(true);
    } finally {
      await new Promise<void>(resolve => { srv.closeAllConnections(); srv.close(() => resolve()); });
    }
  });

  it('records low-confidence-match reason and matchedRuleFile for mismatched Figma rules', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <main>
        <h1 id="wrong-el">Plain heading</h1>
      </main>
    `);
    await page.addScriptTag({ content: bundle });

    const buttonRuleMd = `---
name: cta-button
scope: component
type: button
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
- --accent: #0f62fe

## Anatomy
- container — div: padding 12px 20px, border-radius 8px, background-color #0f62fe (\`--accent\`)

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    const verdict = await page.evaluate(async (md) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const el = document.querySelector('#wrong-el')!;
      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [{
          file: 'figma-com.component.cta-button.design.md',
          name: 'cta-button',
          type: 'button',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          figmaSelector: '#wrong-el',
          markdown: md
        }],
        onVerdicts: () => {}
      });
      await watcher.run({ forceAll: true });
      const v = watcher.verdictForElement(el);
      watcher.stop();
      return v;
    }, buttonRuleMd);

    await context.close();

    expect(verdict?.state).toBe('no-rule');
    expect(verdict?.reason).toBe('low-confidence-match');
    expect(verdict?.matchedRuleFile).toBe('.luci/design/figma-com.component.cta-button.design.md');
    expect(verdict?.note).toBe("This element doesn't look like the Figma layer. Change match?");
  });

  it('never falls back to window width or records 375/1440 when hidden width frame cannot find an element', async () => {
    const html = `<!doctype html><html><head><style>#static-el { padding: 12px; } @media (max-width: 600px) { #client-only { padding: 8px; } }</style></head><body>
      <div id="static-el">Server rendered</div>
    </body></html>`;
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const clientRuleMd = `---
name: client-only-card
scope: component
type: card
source: ${origin}/
selector: "#client-only"
captured: 2026-12-01
method: measured
---

## Tokens
None.

## Anatomy
- container — div: padding 24px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    try {
      // 1. Browser at 1280px (matches neither 375 nor 1440) and #client-only is missing in frame -> 0 widths checked
      const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page1 = await ctx1.newPage();
      await page1.goto(`${origin}/`);
      await page1.addScriptTag({ content: bundle });
      const res1280 = await page1.evaluate(async (md) => {
        const dyn = document.createElement('div');
        dyn.id = 'client-only';
        dyn.style.padding = '24px';
        dyn.textContent = 'Client injected';
        document.body.appendChild(dyn);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          frameTimeoutMs: 250,
          loadRules: async () => [{ file: 'test.component.client-only-card.design.md', name: 'client-only-card', type: 'card', selector: '#client-only', markdown: md }],
          onVerdicts: () => {}
        });
        await watcher.run({ forceAll: true });
        const v = watcher.verdictForElement(dyn);
        watcher.stop();
        return v;
      }, clientRuleMd);
      await ctx1.close();

      expect(res1280?.widthsChecked).toEqual([]);
      expect(res1280?.ruleFile).toBe('.luci/design/test.component.client-only-card.design.md');
      expect(res1280?.reason).toBe('width-not-checked');
      expect(res1280?.note).toBe("Not checked at 375px: Luci couldn't load this width. Not checked at 1440px: Luci couldn't load this width.");

      // 2. Browser at 1440px (matches 1440) and #client-only is missing in 375px frame -> [1440] only + note for 375px
      const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 800 } });
      const page2 = await ctx2.newPage();
      await page2.goto(`${origin}/`);
      await page2.addScriptTag({ content: bundle });
      const res1440 = await page2.evaluate(async (md) => {
        const dyn = document.createElement('div');
        dyn.id = 'client-only';
        dyn.style.padding = '16px';
        dyn.textContent = 'Client injected';
        document.body.appendChild(dyn);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          frameTimeoutMs: 250,
          loadRules: async () => [{ file: 'test.component.client-only-card.design.md', name: 'client-only-card', type: 'card', selector: '#client-only', markdown: md }],
          onVerdicts: () => {}
        });
        await watcher.run({ forceAll: true });
        const v = watcher.verdictForElement(dyn);
        watcher.stop();
        return v;
      }, clientRuleMd);
      await ctx2.close();

      expect(res1440?.widthsChecked).toEqual([1440]);
      expect(res1440?.note).toBe("Not checked at 375px: Luci couldn't load this width.");
    } finally {
      await new Promise<void>(resolve => { srv.closeAllConnections(); srv.close(() => resolve()); });
    }
  });

  it('measures other stated widths via hidden frame even without media queries (vw padding at 1440px window)', async () => {
    // No @media rules anywhere: #vw-card uses 2vw padding (~28.8px at 1440px, ~7.5px at 375px).
    const html = `<!doctype html><html><head><style>
      #vw-card {
        display: block;
        width: 240px;
        padding: 2vw;
        background-color: rgb(255, 255, 255);
        color: rgb(17, 17, 17);
        border-radius: 12px;
      }
    </style></head><body>
      <article id="vw-card">Viewport Padded Card</article>
    </body></html>`;

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const vwRuleMd = `---
name: vw-card
scope: component
type: card
source: ${origin}/
selector: "#vw-card"
captured: 2026-12-01
method: measured
---

## Tokens
None.

## Anatomy
- container — article: padding 29px, background-color #ffffff, color #111111, border-radius 12px

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    try {
      // 1. Real element with vw padding at 1440px window (no media queries) still checks 375px frame -> catches 375px drift
      const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 800 } });
      const page1 = await ctx1.newPage();
      await page1.goto(`${origin}/`);
      await page1.addScriptTag({ content: bundle });
      const resVw = await page1.evaluate(async (md) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const el = document.querySelector('#vw-card')!;
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          loadRules: async () => [{ file: 'test.component.vw-card.design.md', name: 'vw-card', type: 'card', selector: '#vw-card', markdown: md }],
          onVerdicts: () => {}
        });
        await watcher.run({ forceAll: true });
        const v = watcher.verdictForElement(el);
        watcher.stop();
        return v;
      }, vwRuleMd);
      await ctx1.close();

      expect(resVw?.widthsChecked).toEqual([375, 1440]);
      expect(resVw?.state).toBe('drift');
      expect(resVw?.differences.some((d: { property: string; width?: number }) => d.property === 'padding' && d.width === 375)).toBe(true);
      expect(resVw?.differences.some((d: { property: string; width?: number }) => d.property === 'padding' && d.width === 1440)).toBe(false);

      // 2. Client-only element with NO media queries at 1440px window still attempts 375px frame -> [1440] + Not checked at 375px
      const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 800 } });
      const page2 = await ctx2.newPage();
      await page2.goto(`${origin}/`);
      await page2.addScriptTag({ content: bundle });
      const missingRuleMd = vwRuleMd.replace(/#vw-card/g, '#vw-client-only');
      const resMissing375 = await page2.evaluate(async (md) => {
        const dyn = document.createElement('article');
        dyn.id = 'vw-client-only';
        dyn.style.padding = '2vw';
        dyn.style.width = '240px';
        dyn.style.backgroundColor = 'rgb(255, 255, 255)';
        dyn.style.color = 'rgb(17, 17, 17)';
        dyn.style.borderRadius = '12px';
        dyn.textContent = 'Client Only Viewport Padded Card';
        document.body.appendChild(dyn);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          frameTimeoutMs: 250,
          loadRules: async () => [{ file: 'test.component.vw-client-only.design.md', name: 'vw-client-only', type: 'card', selector: '#vw-client-only', markdown: md }],
          onVerdicts: () => {}
        });
        await watcher.run({ forceAll: true });
        const v = watcher.verdictForElement(dyn);
        watcher.stop();
        return v;
      }, missingRuleMd);
      await ctx2.close();

      expect(resMissing375?.widthsChecked).toEqual([1440]);
      expect(resMissing375?.note).toBe("Not checked at 375px: Luci couldn't load this width.");
    } finally {
      await new Promise<void>(resolve => { srv.closeAllConnections(); srv.close(() => resolve()); });
    }
  });

  it('checks all 4 MetricCard instances against one grouped Figma rule without ambiguity', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <section class="metrics-grid" style="display:flex; gap:16px; font-family:Arial, sans-serif; font-size:16px; font-weight:400; line-height:24px;">
        <article class="mc" id="mc-1" style="padding:24px; background-color:#f4f4f5; color:#111111; border-radius:12px;">99% Uptime</article>
        <article class="mc" id="mc-2" style="padding:24px; background-color:#f4f4f5; color:#111111; border-radius:12px;">4.9 Rating</article>
        <article class="mc" id="mc-3" style="padding:24px; background-color:#f4f4f5; color:#111111; border-radius:12px;">12k Users</article>
        <article class="mc" id="mc-4" style="padding:12px; background-color:#f4f4f5; color:#111111; border-radius:12px;">24h Support</article>
      </section>
    `);
    await page.addScriptTag({ content: bundle });

    const metricRuleMd = `---
name: metric-card
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
None.

## Anatomy
- container — div: padding 24px, background-color #f4f4f5, border-radius 12px
- label — text: font-family Arial, sans-serif, font-size 16px, font-weight 400, line-height 24px, color #111111

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    const verdicts = await page.evaluate(async (md) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      function MetricCard() {}
      for (const el of Array.from(document.querySelectorAll('.mc'))) {
        const compFiber = { type: MetricCard, return: null };
        const hostFiber = { type: 'article', return: compFiber };
        (el as unknown as Record<string, unknown>).__reactFiber$test = hostFiber;
      }
      const watcher = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [{
          file: 'figma-com.component.metric-card.design.md',
          name: 'metric-card',
          type: 'card',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          figmaComponent: 'MetricCard',
          markdown: md
        }],
        onVerdicts: () => {}
      });
      const list = await watcher.run({ forceAll: true });
      watcher.stop();
      return list;
    }, metricRuleMd);

    await context.close();

    const metricVerdicts = verdicts.filter((v: { ruleFile: string | null }) => v.ruleFile === '.luci/design/figma-com.component.metric-card.design.md');
    expect(metricVerdicts).toHaveLength(4);
    expect(metricVerdicts.every((v: { name: string }) => v.name === 'MetricCard')).toBe(true);
    expect(verdicts.some((v: { reason?: string; note?: string }) =>
      v.reason === 'ambiguous-rule' || v.note?.includes('More than one saved rule could match')
    )).toBe(false);
    expect(metricVerdicts[0]?.differences).toEqual([]);
    expect(metricVerdicts.filter((v: { state: string }) => v.state === 'on-spec')).toHaveLength(3);
    expect(metricVerdicts.filter((v: { state: string }) => v.state === 'drift')).toHaveLength(1);
  });

  it('does not report an inline styled text range (italic <em> word) as an extra or missing part and checks text-align', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <div id="intro-ok" style="padding:24px; background-color:#f4f4f5; text-align:center;">
        <h2 style="margin:0; font-family:Georgia, serif; font-size:32px; font-weight:400; line-height:40px; color:#111111; text-align:center;">
          Trusted by <em style="font-style:italic;">thousands</em> of teams
        </h2>
      </div>
      <div id="intro-left" style="padding:24px; background-color:#f4f4f5; text-align:left;">
        <h2 style="margin:0; font-family:Georgia, serif; font-size:32px; font-weight:400; line-height:40px; color:#111111; text-align:left;">
          Trusted by <em style="font-style:italic;">thousands</em> of teams
        </h2>
      </div>
      <div id="intro-inherited" style="padding:24px; background-color:#f4f4f5; text-align:center;">
        <h2 style="margin:0; font-family:Georgia, serif; font-size:32px; font-weight:400; line-height:40px; color:#111111;">
          Inherited center heading
        </h2>
      </div>
    `);
    await page.addScriptTag({ content: bundle });

    const introRuleMd = `---
name: intro-content
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
None.

## Anatomy
- container — div: padding 24px, background-color #f4f4f5, text-align center
- heading — span (text): font-family "Georgia", font-size 32px, font-weight 400, line-height 40px, color #111111, text-align center

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;

    const res = await page.evaluate(async (md) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const okEl = document.querySelector('#intro-ok')!;
      const leftEl = document.querySelector('#intro-left')!;
      const w1 = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [{
          file: 'figma-com.component.intro-content.design.md',
          name: 'intro-content',
          type: 'card',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          selector: '#intro-ok',
          markdown: md
        }],
        onVerdicts: () => {}
      });
      await w1.run({ forceAll: true });
      const okVerdict = w1.verdictForElement(okEl);
      w1.stop();

      const w2 = api.startSpecWatcher({
        doc: document,
        debounceMs: 50,
        loadRules: async () => [{
          file: 'figma-com.component.intro-content.design.md',
          name: 'intro-content',
          type: 'card',
          origin: 'figma' as const,
          figmaStatus: 'matched' as const,
          selector: '#intro-left',
          markdown: md
        }],
        onVerdicts: () => {}
      });
      await w2.run({ forceAll: true });
      const leftVerdict = w2.verdictForElement(leftEl);
      w2.stop();

      return { okVerdict, leftVerdict };
    }, introRuleMd);

    await context.close();

    expect(res.okVerdict?.differences).toEqual([]);
    expect(res.okVerdict?.state).toBe('on-spec');
    expect(res.leftVerdict?.state).toBe('drift');
    expect(res.leftVerdict?.differences.some((d: { property: string }) => d.property === 'text-align')).toBe(true);
    expect(res.leftVerdict?.differences.some((d: { kind: string }) => d.kind === 'part')).toBe(false);

    // Container without text-align + text part with text-align center matches container with text-align: center,
    // and older rule without text-align on text part ignores inherited text-align on h2.
    const ctxTextAlign = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageTa = await ctxTextAlign.newPage();
    await pageTa.setContent(`
      <div id="intro-inh" style="padding:24px; background-color:#f4f4f5; text-align:center;">
        <h2 style="margin:0; font-family:Georgia, serif; font-size:32px; font-weight:400; line-height:40px; color:#111111;">
          Inherited center
        </h2>
      </div>
    `);
    await pageTa.addScriptTag({ content: bundle });
    const taRes = await pageTa.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const el = document.querySelector('#intro-inh')!;
      const figmaNoContainerAlign = `---
name: intro-content
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
None.

## Anatomy
- container — div: padding 24px, background-color #f4f4f5
- heading — span (text): font-family "Georgia", font-size 32px, font-weight 400, line-height 40px, color #111111, text-align center

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;
      const olderNoChildAlign = `---
name: intro-content
scope: component
type: card
source: https://www.figma.com/design/SampleFileKey12345678901
origin: figma
captured: 2026-12-01
method: imported
---

## Tokens
None.

## Anatomy
- container — div: padding 24px, background-color #f4f4f5, text-align center
- heading — span (text): font-family "Georgia", font-size 32px, font-weight 400, line-height 40px, color #111111

## States
| State | Changes |
| --- | --- |

## Motion
- None.
`;
      const runRule = async (md: string) => {
        const w = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          loadRules: async () => [{
            file: 'figma-com.component.intro-content.design.md',
            name: 'intro-content',
            type: 'card',
            origin: 'figma' as const,
            figmaStatus: 'matched' as const,
            selector: '#intro-inh',
            markdown: md
          }],
          onVerdicts: () => {}
        });
        await w.run({ forceAll: true });
        const v = w.verdictForElement(el);
        w.stop();
        return v;
      };
      return {
        inferredContainer: await runRule(figmaNoContainerAlign),
        olderInheritedChild: await runRule(olderNoChildAlign)
      };
    });
    await ctxTextAlign.close();
    expect(taRes.inferredContainer?.state).toBe('on-spec');
    expect(taRes.inferredContainer?.differences).toEqual([]);
    expect(taRes.olderInheritedChild?.state).toBe('on-spec');
    expect(taRes.olderInheritedChild?.differences).toEqual([]);
  });

  it('prefers stable selectors (component name, data attribute, or semantic class) over nth-of-type and survives sibling reordering', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <main>
        <section class="pricing">
          <div class="filler">Banner</div>
          <article data-component="MetricCard" class="flex p-4">Metric A</article>
          <div data-testid="intro-block" class="flex flex-col p-6 gap-4">Intro</div>
          <div class="flex p-4 gap-4 intro-content rounded-lg bg-white text-sm">Semantic class</div>
          <div class="flex flex-col p-4 rounded-xl bg-white" id="react-only-target">React utility card</div>
          <div class="Card_root__a1b2c p-4">Hashed sibling 1</div>
          <div class="Card_root__d3e4f p-4">Hashed sibling 2</div>
          <div class="card">Pricing card</div>
        </section>
        <section class="footer-notes">
          <div class="card">Footer card</div>
        </section>
        <section class="metrics-section">
          <div class="metrics-section__intro">Intro BEM</div>
          <article class="metric-card metric-card--tall metric-card--forest">Metric 1</article>
          <article class="metric-card metric-card--compact metric-card--moss">Metric 2</article>
        </section>
      </main>
    `);
    await page.addScriptTag({ content: bundle });

    const out = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;

      // Attach a React component fiber on a Tailwind-only element with no semantic class or data-* (strip id too)
      const reactEl = document.querySelector('#react-only-target')!;
      reactEl.removeAttribute('id');
      function UtilityCard() {}
      const compFiber = { type: UtilityCard, return: null };
      (reactEl as unknown as Record<string, unknown>).__reactFiber$test = { type: 'div', return: compFiber };

      const dataCompEl = document.querySelector('[data-component="MetricCard"]')!;
      const testIdEl = document.querySelector('[data-testid="intro-block"]')!;
      const semClassEl = document.querySelector('.intro-content')!;
      const scopedCardEl = document.querySelector('.pricing .card')!;
      const bareEl = document.querySelector('.Card_root__d3e4f')!;
      const bemIntroEl = document.querySelector('.metrics-section__intro')!;
      const metric1El = document.querySelector('.metric-card--forest')!;
      function MetricCard() {}
      (metric1El as unknown as Record<string, unknown>).__reactFiber$test = { type: 'article', return: { type: MetricCard, return: null } };

      const picks = {
        dataComp: api.stableMatchForElement(dataCompEl, document),
        testId: api.stableMatchForElement(testIdEl, document),
        semClass: api.stableMatchForElement(semClassEl, document),
        reactUtility: api.stableMatchForElement(reactEl, document),
        scopedCard: api.stableMatchForElement(scopedCardEl, document),
        bareFallback: api.stableMatchForElement(bareEl, document),
        bemIntro: api.stableMatchForElement(bemIntroEl, document),
        metricCardShared: api.stableMatchForElement(metric1El, document)
      };

      // Reorder siblings inside .pricing: move testIdEl, semClassEl, and reactEl to the top & prepend a new <div>
      const pricing = document.querySelector('.pricing')!;
      const inserted = document.createElement('div');
      inserted.textContent = 'Inserted before';
      pricing.prepend(inserted);
      pricing.appendChild(testIdEl);
      pricing.insertBefore(semClassEl, pricing.firstChild);
      pricing.insertBefore(reactEl, pricing.firstChild);

      const live = api.liveSnapshot(document);
      const testIdRule = {
        file: 'figma-com.component.intro.design.md',
        name: 'intro',
        type: 'card',
        origin: 'figma' as const,
        figmaStatus: 'matched' as const,
        selector: picks.testId.selector,
        markdown: '---\nname: intro\n---\n'
      };
      const semClassRule = {
        file: 'figma-com.component.intro-content.design.md',
        name: 'intro-content',
        type: 'card',
        origin: 'figma' as const,
        figmaStatus: 'matched' as const,
        selector: picks.semClass.selector,
        markdown: '---\nname: intro-content\n---\n'
      };
      const reactRule = {
        file: 'figma-com.component.utility-card.design.md',
        name: 'utility-card',
        type: 'card',
        origin: 'figma' as const,
        figmaStatus: 'matched' as const,
        figmaComponent: picks.reactUtility.component,
        markdown: '---\nname: utility-card\n---\n'
      };

      const rules = [testIdRule, semClassRule, reactRule];
      const empty = new Map<string, string>();
      return {
        picks,
        afterReorder: {
          testId: api.matchRuleForElement(testIdEl, live.entryFor(testIdEl)!, rules, empty).rule?.file ?? null,
          semClass: api.matchRuleForElement(semClassEl, live.entryFor(semClassEl)!, rules, empty).rule?.file ?? null,
          reactUtility: api.matchRuleForElement(reactEl, live.entryFor(reactEl)!, rules, empty).rule?.file ?? null
        }
      };
    });

    await context.close();

    expect(out.picks.dataComp).toEqual({ component: 'MetricCard', selector: '[data-component="MetricCard"]' });
    expect(out.picks.testId).toEqual({ selector: '[data-testid="intro-block"]' });
    expect(out.picks.semClass).toEqual({ selector: '.intro-content' });
    expect(out.picks.reactUtility).toEqual({ component: 'UtilityCard' });
    expect(out.picks.scopedCard).toEqual({ selector: '.pricing .card' });
    expect(out.picks.bareFallback.selector).toContain('nth-of-type');
    expect(out.picks.bemIntro).toEqual({ selector: '.metrics-section__intro' });
    expect(out.picks.metricCardShared).toEqual({ component: 'MetricCard', selector: '.metric-card' });

    expect(out.afterReorder.testId).toBe('figma-com.component.intro.design.md');
    expect(out.afterReorder.semClass).toBe('figma-com.component.intro-content.design.md');
    expect(out.afterReorder.reactUtility).toBe('figma-com.component.utility-card.design.md');
  });

  it('checks each rule at its own stated widths: 1-width Figma rule only at 1440px, un-annotated rule at 375px and 1440px', async () => {
    const html = `<!doctype html><html><head><style>
      #figma-box { display: flex; flex-direction: column; padding: 24px; background-color: #ffffff; }
      #figma-box .lbl { font-family: Arial, sans-serif; font-size: 16px; font-weight: 400; line-height: 24px; color: #111111; }
      @media (max-width: 600px) {
        #figma-box { padding: 8px; }
      }
      #manual-box { display: block; padding: 16px; background-color: #eeeeee; color: #111111; font-family: Arial, sans-serif; font-size: 16px; }
    </style></head><body>
      <div id="figma-box"><span class="lbl">Figma Box</span></div>
      <div id="manual-box">Manual Box</div>
    </body></html>`;

    const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end(html); });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    try {
      const figmaRuleMd = [
        '---',
        'name: figma-box',
        'scope: component',
        'type: card',
        'source: https://www.figma.com/design/abc',
        'selector: "#figma-box"',
        'captured: "2026-12-01"',
        'method: imported',
        'origin: figma',
        '---',
        '',
        '## Tokens',
        '- The component uses no custom properties.',
        '',
        '## Anatomy',
        '- container — div (flex): display flex, flex-direction column, padding 24px, background-color #ffffff',
        '- label — text (1): font-family Arial, font-size 16px, font-weight 400, line-height 24px, color #111111',
        '',
        '## States',
        '- No state styles.',
        '',
        '## Motion',
        '- None.',
        '',
        '## Responsive',
        '- Checked at 1440px (this width came from the Figma frame).'
      ].join('\n');

      const ctx = await browser.newContext({ viewport: { width: 1440, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${origin}/`);
      await page.addScriptTag({ content: bundle });
      const res = await page.evaluate(async (figmaMd) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = (window as any).LuciCapture;
        const figEl = document.querySelector('#figma-box')!;
        const manEl = document.querySelector('#manual-box')!;
        const manualMd = await api.captureElementRuleMarkdown(manEl, document);
        const watcher = api.startSpecWatcher({
          doc: document,
          debounceMs: 50,
          loadRules: async () => [
            { file: 'figma-com.component.figma-box.design.md', scope: 'component', name: 'figma-box', type: 'card', origin: 'figma', figmaStatus: 'matched', selector: '#figma-box', markdown: figmaMd },
            { file: 'example-com.component.manual-box.design.md', scope: 'component', name: 'manual-box', type: 'card', selector: '#manual-box', markdown: manualMd },
            { file: 'figma-com.section.metrics.design.md', scope: 'section', name: 'metrics', type: 'section', markdown: '---\nname: metrics\n---\n\n## Responsive\n- Checked at 1440px (this width came from the Figma frame).\n' }
          ],
          onVerdicts: () => {}
        });
        await watcher.run({ forceAll: true });
        const figVerdict = watcher.verdictForElement(figEl);
        const manVerdict = watcher.verdictForElement(manEl);
        watcher.stop();
        return { figVerdict, manVerdict };
      }, figmaRuleMd);
      await ctx.close();

      expect(res.figVerdict?.differences).toEqual([]);
      expect(res.figVerdict?.state).toBe('on-spec');
      expect(res.figVerdict?.widthsChecked).toEqual([1440]);
      expect(res.manVerdict?.state).toBe('on-spec');
      expect(res.manVerdict?.widthsChecked).toEqual([375, 1440]);
    } finally {
      await new Promise<void>(resolve => { srv.closeAllConnections(); srv.close(() => resolve()); });
    }
  });
});
