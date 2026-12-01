/// <reference lib="dom" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { extractProjectWidths } from '../src/ui/specWatcher.js';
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
  it('extractProjectWidths reads Responsive breakpoints or defaults to [375, 1440]', () => {
    expect(extractProjectWidths([])).toEqual([375, 1440]);
    expect(extractProjectWidths([
      {
        file: 'app.component.card.design.md',
        name: 'card',
        type: 'card',
        markdown: '---\nname: card\n---\n\n## Responsive\n| Part | Property | 480px | 1280px |\n'
      }
    ])).toEqual([480, 1280]);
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

  it('displayNameForElement uses clean landmark, aria-label, and heading names instead of concatenated child text', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent(`
      <header><a href="/">Luci</a><nav aria-label="Main navigation"><a>Devtool</a><a>Docs</a></nav><button>Get started</button></header>
      <a class="card"><h3>On spec &amp; agent gate</h3><p>Long body description here</p><span>See On spec</span></a>
      <footer><p>Get local-first design control experience</p><a>Privacy</a></footer>
    `);
    await page.addScriptTag({ content: bundle });
    const names = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).LuciCapture;
      const live = api.liveSnapshot(document);
      const forSel = (sel: string) => {
        const el = document.querySelector(sel)!;
        const entry = live.entryFor(el);
        return api.displayNameForElement(el, entry, null);
      };
      return {
        header: forSel('header'),
        nav: forSel('nav'),
        card: forSel('a.card'),
        footer: forSel('footer')
      };
    });
    await context.close();
    expect(names).toEqual({
      header: 'Header',
      nav: 'Main navigation',
      card: 'On spec & agent gate',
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
});
