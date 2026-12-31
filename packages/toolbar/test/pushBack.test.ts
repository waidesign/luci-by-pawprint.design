/// <reference lib="dom" />
/** Push back in a real browser: a real Vite app, the real hooks, `luci serve` and the toolbar. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { FeedbackStore } from '@luci-dev/brain';
import { launch } from '../../capture/test/browser.js';
import { buildToolbarBundle, openFixtureApp, runAgentTurn, styleOf } from './blinkHelpers.js';

let browser: Browser;
let bundle: string;
const cleanups: (() => Promise<void> | void)[] = [];
beforeAll(async () => { [browser, bundle] = await Promise.all([launch(), buildToolbarBundle()]); }, 60_000);
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
afterAll(async () => { await browser?.close(); });

const CSS = '.card { padding: 8px; border: 1px solid #ccc; margin: 0 0 8px; }\n';
const files = (titles = ['One', 'Two', 'Three']): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'push-back-app', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
  'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
  'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Shop</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
  'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
  'src/Card.css': CSS,
  'src/Card.jsx': "import './Card.css';\nexport function Card({ id, title }) {\n  return <article id={id} className=\"card\">{title}</article>;\n}\n",
  'src/App.jsx': `import { Card } from './Card.jsx';\nconst titles = ${JSON.stringify(titles)};\nexport default function App() {\n  return <main>{titles.map((t, i) => <Card key={i} id={'c' + (i + 1)} title={t} />)}</main>;\n}\n`
});
type App = Awaited<ReturnType<typeof openFixtureApp>>;
const open = (options: Partial<Parameters<typeof openFixtureApp>[0]> = {}) => openFixtureApp({ browser, bundle, cleanups, files: files(), ...options });
const pushBacks = (app: App) => new FeedbackStore(app.dir).list().filter(i => i.pushBack);
const padding = (page: Page, id: string) => styleOf(page, id, 'padding-top');
/** One agent turn that writes Card.css. */
const cssTurn = (app: App, css: string, shows: string, on = '#c2') => runAgentTurn(app, [{
  file: 'src/Card.css',
  apply: async () => { app.write('src/Card.css', css); await expect.poll(() => padding(app.page, on)).toBe(shows); }
}]);
/** The person asks for more room on card 1; the agent changes every card. */
async function withSideEffect(options: Partial<Parameters<typeof openFixtureApp>[0]> = {}): Promise<App> {
  const app = await open(options);
  await app.annotate('#c1', 'More room here');
  await cssTurn(app, CSS.replace('8px;', '20px;'), '20px');
  await app.openChangesTab();
  return app;
}
const button = (page: Page) => page.locator('[data-action="blink-push-back"]');
const sent = (page: Page) => expect.poll(() => button(page).innerText(), { timeout: 10_000 }).toBe('Sent to your agent');

describe('Push back', { timeout: 120_000 }, () => {
  it('is on Side effect rows only, sends the whole row as one note, and stays sent after a double click and a reload', async () => {
    const app = await withSideEffect();
    expect(await button(app.page).count()).toBe(1);
    expect(await app.page.locator('[data-bucket="side-effect"] [data-action="blink-push-back"]').count()).toBe(1);
    expect(await app.page.locator('[data-bucket="asked-for"]').count()).toBe(1);
    expect([await button(app.page).innerText(), await button(app.page).getAttribute('aria-label'), await button(app.page).getAttribute('data-tip'), await button(app.page).getAttribute('title')])
      .toEqual(['Push back', 'Push back side effect on Card', null, null]);

    // Two clicks before anything renders, then the words on the way
    const words = await app.page.evaluate(async () => {
      const root = document.querySelector('luci-on-spec')!.shadowRoot!;
      const b = () => root.querySelector<HTMLButtonElement>('[data-action="blink-push-back"]')!;
      const seen: string[] = [];
      b().click(); b().click();
      for (let i = 0; i < 400 && seen.at(-1) !== 'Sent to your agent'; i++) {
        const text = b().textContent!.trim();
        if (seen.at(-1) !== text) seen.push(text);
        await new Promise(r => setTimeout(r, 5));
      }
      return seen;
    });
    expect(words.filter(w => w !== 'Push back')).toEqual(['Sending…', 'Sent to your agent']);
    expect(await button(app.page).isDisabled()).toBe(true);
    const [note, ...rest] = pushBacks(app);
    expect(rest).toEqual([]);
    expect([note!.intent, note!.status, note!.comment, note!.target.selector]).toEqual(['fix', 'pending', 'Push back side effect on Card', '#c2']);
    expect(note!.target.source?.file).toBe('src/Card.jsx');
    expect(note!.pushBack!.file).toBe('src/Card.css');
    expect(note!.pushBack!.elements.map(e => [e.selector, e.text])).toEqual([['#c2', 'Two'], ['#c3', 'Three']]);
    expect(note!.pushBack!.changes).toContainEqual({ kind: 'style', property: 'padding-top', from: '8px', to: '20px' });
    expect(note!.pushBack!.reason).toMatch(/^This changed because Card is used in /);
    expect(note!.pushBack!.keep.join()).toContain('Card: padding 8px → 20px');

    await app.page.reload();
    await app.settled();
    await app.openChangesTab();
    await sent(app.page);
    expect(pushBacks(app).length).toBe(1);
  });

  it('two tabs that push the same side effect back make one note', async () => {
    const app = await open();
    await app.annotate('#c1', 'More room here');
    const second = await app.ctx.newPage();
    await second.goto(app.page.url());
    await app.settled(second);
    await cssTurn(app, CSS.replace('8px;', '20px;'), '20px');
    for (const p of [app.page, second]) {
      await app.openChangesTab(p);
      await button(p).waitFor({ timeout: 20_000 });
    }
    await Promise.all([app.page, second].map(p => button(p).click()));
    await Promise.all([app.page, second].map(sent));
    expect(pushBacks(app).length).toBe(1);
  });

  it('does not count as asked for: a later change on the pushed back element is a side effect again', async () => {
    const app = await withSideEffect();
    await button(app.page).click();
    await sent(app.page);
    await cssTurn(app, CSS.replace('8px;', '32px;'), '32px');
    const counts = app.summary()!.counts;
    expect([counts.askedFor, counts.sideEffects]).toEqual([1, 2]);
    // Not undone, only changed again: the note stays open, and this is another change to push back
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
    await app.openChangesTab();
    expect(await button(app.page).innerText()).toBe('Push back');
  });

  it('closes by itself once every element has its old value, not before', async () => {
    const app = await withSideEffect();
    await button(app.page).click();
    await sent(app.page);
    // The peek shows the old values without a change in the code
    await app.page.locator('[data-bucket="side-effect"] [data-action="blink-peek"]').click();
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
    // Feedback shows the note without a reload
    const pin = app.page.locator('[data-marker="P1-A2"]');
    expect(await pin.getAttribute('data-status')).toBe('new');
    await app.page.locator('[data-bucket="side-effect"] [data-action="blink-peek"]').click();
    // One of the two is back
    await cssTurn(app, `${CSS.replace('8px;', '20px;')}#c2 { padding: 8px; }\n`, '8px');
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
    // Both are
    await cssTurn(app, `${CSS}#c1 { padding: 20px; }\n`, '8px', '#c3');
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
    expect(await padding(app.page, '#c1')).toBe('20px');
    await expect.poll(() => pin.getAttribute('data-status')).toBe('done');
    // And the way back is what they asked for, not a new side effect to push back
    expect(app.summary()!.counts.sideEffects).toBe(0);
    expect(app.summary()!.counts.askedFor).toBe(1);
    await app.openChangesTab();
    expect(await button(app.page).count()).toBe(0);
    // The person's own note is theirs to close
    expect(new FeedbackStore(app.dir).list().filter(i => !i.pushBack).map(i => i.status)).toEqual(['pending']);
  });

  it('wave4 check: says what each element had, and closes once an outline and every text are back', async () => {
    const app = await open();
    await app.annotate('#c1', 'More room here');
    const card = files()['src/Card.jsx']!;
    const text = (id: string) => app.page.locator(id).innerText();
    await runAgentTurn(app, [
      { file: 'src/Card.jsx', apply: async () => { app.write('src/Card.jsx', card.replace('{title}<', "{title + ' new'}<")); await expect.poll(() => text('#c3')).toBe('Three new'); } },
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', CSS.replace('8px;', '20px; outline: 2px solid red;')); await expect.poll(() => padding(app.page, '#c2')).toBe('20px'); } }
    ]);
    await app.openChangesTab();
    expect(await button(app.page).count()).toBe(1);
    await button(app.page).click();
    await sent(app.page);
    const { changes, elements } = pushBacks(app)[0]!.pushBack!;
    expect(changes.map(c => c.kind)).not.toContain('text');
    expect(changes).toContainEqual({ kind: 'style', property: 'outline-style', from: '', to: 'solid' });
    expect(elements.map(e => [e.selector, e.changes])).toEqual([
      ['#c2', [{ kind: 'text', property: 'text', from: 'Two', to: 'Two new' }]],
      ['#c3', [{ kind: 'text', property: 'text', from: 'Three', to: 'Three new' }]]
    ]);

    await runAgentTurn(app, [
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', `${CSS}#c1 { padding: 20px; outline: 2px solid red; }\n`); await expect.poll(() => padding(app.page, '#c2')).toBe('8px'); } },
      { file: 'src/Card.jsx', apply: async () => { app.write('src/Card.jsx', card.replace('{title}<', "{id === 'c1' ? title + ' new' : title}<")); await expect.poll(() => text('#c3')).toBe('Three'); } }
    ]);
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
    expect(app.summary()!.counts.sideEffects).toBe(0);
  });

  it('wave4 check: stays open when the agent undoes it and changes it again in the same turn', async () => {
    const app = await withSideEffect();
    await button(app.page).click();
    await sent(app.page);
    await runAgentTurn(app, [
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', CSS); await expect.poll(() => padding(app.page, '#c2')).toBe('8px'); } },
      // Long enough for Luci to read the page in between
      { file: 'src/Card.css', apply: async () => { await app.page.waitForTimeout(2500); app.write('src/Card.css', CSS.replace('8px;', '20px;')); await expect.poll(() => padding(app.page, '#c2')).toBe('20px'); } }
    ]);
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
  });

  // Luci follows a heading by itself, and a <b> only as text of the card
  for (const tag of ['h3', 'b']) it(`round5 check: stays open while a <${tag}> inside is still changed`, async () => {
    const card = files()['src/Card.jsx']!.replace('{title}<', `<${tag}>{title}</${tag}><i>{id}</i><`);
    const app = await open({ files: { ...files(), 'src/Card.jsx': card } });
    await app.annotate('#c1', 'More room here');
    const inside = () => app.page.locator(`#c3 ${tag}`).innerText();
    await runAgentTurn(app, [
      { file: 'src/Card.jsx', apply: async () => { app.write('src/Card.jsx', card.replace('{title}', "{title + ' new'}")); await expect.poll(inside).toBe('Three new'); } },
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', CSS.replace('8px;', '20px;')); await expect.poll(() => padding(app.page, '#c2')).toBe('20px'); } }
    ]);
    await app.openChangesTab();
    await button(app.page).click();
    await sent(app.page);
    const { elements } = pushBacks(app)[0]!.pushBack!;
    if (tag === 'h3') expect(elements.map(e => e.inside?.map(i => i.changes))).toEqual(['Two', 'Three'].map(t => [[{ kind: 'text', property: 'text', from: t, to: `${t} new` }]]));
    else expect(elements.map(e => e.insideUnsure)).toEqual([true, true]);

    await cssTurn(app, `${CSS}#c1 { padding: 20px; }\n`, '8px');
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
    if (tag === 'b') return;
    await runAgentTurn(app, [{ file: 'src/Card.jsx', apply: async () => { app.write('src/Card.jsx', card.replace('{title}', "{id === 'c1' ? title + ' new' : title}")); await expect.poll(inside).toBe('Three'); } }]);
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
  });

  it('round5 check: an added class that shows no style is in the note next to a text, and both must be back', async () => {
    const card = files()['src/Card.jsx']!;
    const app = await open();
    await app.annotate('#c1', 'Another title');
    const text = () => app.page.locator('#c3').innerText();
    const turn = (code: string, shows: string) => runAgentTurn(app, [{ file: 'src/Card.jsx', apply: async () => { app.write('src/Card.jsx', code); await expect.poll(text).toBe(shows); } }]);
    const changed = card.replace('{title}<', "{title + ' new'}<").replace('"card"', '"card extra"');
    await turn(changed, 'Three new');
    await app.openChangesTab();
    await button(app.page).first().click();
    await expect.poll(() => pushBacks(app).length).toBe(1);
    const { changes, elements } = pushBacks(app)[0]!.pushBack!;
    expect([...changes, ...(elements[0]!.changes ?? [])]).toContainEqual({ kind: 'class', property: 'class', from: 'card', to: 'card extra' });
    await turn(changed.replace("title + ' new'", 'title'), 'Three');
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
  });

  it('round5 check: names no file when another edited one can have caused a part of it', async () => {
    const theme = (name: string) => `import { useEffect } from 'react';\nexport function Toggle() { useEffect(() => { document.documentElement.dataset.theme = '${name}'; }); return <button>Theme</button>; }\n`;
    const app = await open({ files: {
      ...files(),
      'src/theme.css': '[data-theme="dark"] .card { color: rgb(200, 0, 0); }\n',
      'src/Toggle.jsx': theme('light'),
      'src/App.jsx': files()['src/App.jsx']!.replace('<main>', '<main><Toggle />').replace("import { Card }", "import './theme.css';\nimport { Toggle } from './Toggle.jsx';\nimport { Card }")
    } });
    await app.annotate('#c1', 'More room here');
    await runAgentTurn(app, [
      { file: 'src/Toggle.jsx', apply: async () => { app.write('src/Toggle.jsx', theme('dark')); await expect.poll(() => styleOf(app.page, '#c2', 'color')).toBe('rgb(200, 0, 0)'); } },
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', CSS.replace('8px;', '20px;')); await expect.poll(() => padding(app.page, '#c2')).toBe('20px'); } }
    ]);
    await app.openChangesTab();
    await button(app.page).first().click();
    await expect.poll(() => pushBacks(app).length).toBe(1);
    const { changes, file } = pushBacks(app)[0]!.pushBack!;
    expect(changes.map(c => c.property)).toEqual(expect.arrayContaining(['padding-top', 'color']));
    expect(file).toBeUndefined();
  });

  it('round5 check: the app showing the old value itself, without an edit, is no undo', async () => {
    const css = '.card { padding: 8px; }\n.list .card { padding: 9px; }\n';
    const app = await open({ files: { ...files(), 'src/Card.css': css } });
    await app.annotate('#c1', 'More room here');
    await cssTurn(app, css.replace('8px', '20px'), '20px');
    await app.openChangesTab();
    await button(app.page).click();
    await sent(app.page);
    // The same value as before, from a view that the person opens
    await app.page.evaluate(() => { document.querySelector('main')!.insertAdjacentHTML('beforebegin', '<style>.list .card { padding: 8px !important; }</style>'); document.querySelector('main')!.className = 'list'; });
    await expect.poll(() => padding(app.page, '#c2')).toBe('8px');
    await app.page.waitForTimeout(3000);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
  });

  it('an undo that changes something else too leaves that a side effect', async () => {
    const app = await withSideEffect();
    await button(app.page).click();
    await sent(app.page);
    await cssTurn(app, `${CSS.replace('margin', 'color: rgb(200, 0, 0); margin')}#c1 { padding: 20px; }\n`, '8px', '#c3');
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
    expect(app.summary()!.counts.sideEffects).toBe(2);
    // Later turns are judged as always: the closed note explains nothing any more, not even the same way back
    const red = `${CSS.replace('margin', 'color: rgb(200, 0, 0); margin')}#c1 { padding: 20px; }\n`;
    await cssTurn(app, red.replace('8px;', '20px;'), '20px');
    await cssTurn(app, red, '8px');
    expect(app.summary()!.counts.sideEffects).toBe(2);
  });

  it('pushes back an attribute too, and closes once it is gone', async () => {
    const app = await open();
    await app.annotate('#c1', 'Mark this one');
    const mark = (code: string, on: string | null) => runAgentTurn(app, [{
      file: 'src/Card.jsx',
      apply: async () => {
        app.write('src/Card.jsx', files()['src/Card.jsx']!.replace('className="card"', `className="card" data-mark={${code}}`));
        await expect.poll(() => app.page.locator('#c2').getAttribute('data-mark')).toBe(on);
      }
    }]);
    await mark('"yes"', 'yes');
    await app.openChangesTab();
    await button(app.page).click();
    await sent(app.page);
    expect(pushBacks(app)[0]!.pushBack!.changes).toEqual([{ kind: 'attribute', property: 'data-mark', from: '', to: 'yes' }]);
    await mark('id === "c1" ? "yes" : undefined', null);
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
    expect(app.summary()!.counts.sideEffects).toBe(0);
  });

  it('stays open when an element is gone or another one took its place, also with the old value on the page', async () => {
    const app = await withSideEffect();
    await button(app.page).click();
    await sent(app.page);
    await runAgentTurn(app, [
      { file: 'src/App.jsx', apply: async () => { app.save('src/App.jsx', '"Two","Three"', '"Other","Three"'); await expect.poll(() => app.page.locator('#c2').innerText()).toBe('Other'); } },
      { file: 'src/Card.css', apply: async () => { app.write('src/Card.css', CSS); await expect.poll(() => padding(app.page, '#c2')).toBe('8px'); } }
    ]);
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
    await runAgentTurn(app, [{ file: 'src/App.jsx', apply: async () => { app.save('src/App.jsx', ',"Other","Three"', ''); await expect.poll(() => app.page.locator('article').count()).toBe(1); } }]);
    await app.page.waitForTimeout(1500);
    expect(pushBacks(app).map(i => i.status)).toEqual(['pending']);
  });

  it('does not take another window size, a dark theme or a Layout plan for the undo', async () => {
    const wide = (px: string) => `${CSS}@media (min-width: 1000px) and (prefers-color-scheme: light) { .card { padding: ${px}; } }\n`;
    const app = await open({ files: { ...files(['One', 'Two']), 'src/Card.css': wide('8px') } });
    await app.annotate('#c1', 'More room here');
    await cssTurn(app, wide('20px'), '20px');
    await app.openChangesTab();
    await button(app.page).click();
    await sent(app.page);
    const still = async (what: string) => {
      await expect.poll(() => padding(app.page, '#c2')).toBe('8px');
      // Something else changes on the page, so Luci reads it again
      await app.page.evaluate(() => { document.title = 'read again'; document.querySelector('#c1')!.setAttribute('data-n', String(Math.random())); });
      await app.page.waitForTimeout(2000);
      expect(pushBacks(app).map(i => i.status), what).toEqual(['pending']);
    };
    await app.page.setViewportSize({ width: 800, height: 900 });
    await still('narrow window');
    await app.page.setViewportSize({ width: 1280, height: 900 });
    await app.page.emulateMedia({ colorScheme: 'dark' });
    await still('dark');
    await app.page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => padding(app.page, '#c2')).toBe('20px');

    await app.page.click('[data-mode="layout"]');
    // A click before Layout listens selects nothing, so click until its fields are there
    await expect.poll(async () => {
      if (await app.page.locator('#input-padding-top').count()) return true;
      await app.page.click('#c2', { force: true });
      return app.page.locator('#input-padding-top').waitFor({ timeout: 1000 }).then(() => true, () => false);
    }, { timeout: 20_000 }).toBe(true);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      await app.page.fill(`#input-padding-${side}`, '8px');
      await app.page.keyboard.press('Enter');
    }
    await still('Layout plan');
    await app.page.click('[data-mode="feedback"]');
    await expect.poll(() => padding(app.page, '#c2')).toBe('20px');
    // Undone for real, in the size and theme it was seen in
    await cssTurn(app, `${wide('8px')}#c1 { padding: 20px !important; }\n`, '8px');
    await expect.poll(() => pushBacks(app).map(i => i.status), { timeout: 15_000 }).toEqual(['resolved']);
  });

  it('copies the text when luci serve is gone, and shows it to select when it can not copy either', async () => {
    const app = await withSideEffect();
    await app.page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { (window as unknown as { copied: string }).copied = t; } } });
    });
    // Only this request fails, as when luci serve stops between two reads
    await app.page.route('**/blink/pushback', r => r.abort());
    const status = app.page.locator('[data-part="push-back-status"]');
    await button(app.page).click();
    await expect.poll(() => status.innerText()).toBe('Copied. Paste it to your agent.');
    const copied = await app.page.evaluate(() => (window as unknown as { copied: string }).copied);
    expect(copied).toContain('Undo only this side effect on all 2 elements');
    expect(copied).toContain('style "padding-top": was "8px", is now "20px"');

    await app.page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
      document.execCommand = () => false;
    });
    await button(app.page).click();
    await expect.poll(() => status.innerText()).toBe("Couldn't send or copy. Select the text below and copy it.");
    expect(await app.page.locator('[data-part="push-back-text"]').inputValue()).toBe(copied);
    expect(pushBacks(app)).toEqual([]);
    // It runs again: the same button sends
    await app.page.unroute('**/blink/pushback');
    await button(app.page).click();
    await sent(app.page);
    expect(await app.page.locator('[data-part="push-back-text"]').count()).toBe(0);
  });
});
