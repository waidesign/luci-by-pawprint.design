/**
 * Who may talk to `luci serve` (brief 12): the app addresses the person allowed and Luci's extension.
 * These tests start the bridge as `luci serve` does, without the helper the other tests use.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { run } from '../src/index.js';
import { terminalAnswers } from '../src/serve/addressQuestions.js';
import { localAddress, readAllowedOrigins } from '../src/serve/allowedOrigins.js';
import { LUCI_EXTENSION_IDS, startBridge, type Bridge, type BridgeOptions } from '../src/serve/bridge.js';
import { fakeContext, tempProject } from './helpers.js';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const APP = 'http://localhost:5173';
const EXTENSION = `chrome-extension://${LUCI_EXTENSION_IDS[0]}`;

const bridges: Bridge[] = [];
afterEach(async () => { for (const b of bridges.splice(0)) await b.close(); });

/** Write `serve` into the project's brain.json, as a person editing it would. */
function setServe(dir: string, serve: unknown): void {
  const file = path.join(dir, '.luci', 'brain.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')) as object, serve }, null, 2), 'utf8');
}

/** A project whose `serve.allowedOrigins` names the app, and its bridge as `luci serve` starts it. */
async function project(allowedOrigins: unknown = [APP], options: Partial<BridgeOptions> = {}) {
  const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
  await initProject(dir, { registry: new SkillRegistry({ user: false }) });
  setServe(dir, { allowedOrigins });
  const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => 'window.luciToolbarLoaded = true;', ...options });
  bridges.push(bridge);
  return { dir, bridge };
}

/** One request with full control over headers (fetch would not let us set Host or Origin). */
function request(bridge: { port: number }, method: string, route: string, options: { origin?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : method === 'DELETE' ? '' : JSON.stringify(options.body ?? {});
  const headers: Record<string, string> = {
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(body === undefined ? {} : { 'x-luci': '1', 'content-type': 'application/json' }),
    ...options.headers
  };
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: () => any }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: bridge.port, method, path: route, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode!, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
/** What an address `luci serve` doesn't know reads: this sentence and nothing else. */
const unknownAddress = (address: string) => ({
  error: `Luci doesn't know this address yet: ${address}. If it's your app, run \`luci toolbar allow ${address}\` in your project.`
});
/** Every route a toolbar or the extension calls. */
const READS = ['/health', '/feedback', '/checks', '/tokens', '/design', '/design/x.design.md', '/spec', '/spec/settings', '/profile', '/figma', '/figma/questions', '/figma/diff', '/updates', '/blink/context', '/blink/records'];
const WRITES: [method: string, route: string][] = [
  ['POST', '/resolve'], ['POST', '/feedback'], ['POST', '/feedback/prompt'], ['POST', '/feedback/clear'], ['PATCH', '/feedback/P1-A1'], ['DELETE', '/feedback/P1-A1'],
  ['POST', '/checks'], ['POST', '/design'], ['DELETE', '/design/x.design.md'], ['POST', '/design/restore'], ['POST', '/rule'],
  ['POST', '/spec/verdicts'], ['POST', '/spec/excuse'], ['POST', '/spec/update-rule'], ['POST', '/spec/reviewed'], ['POST', '/spec/send-back'], ['PATCH', '/spec/settings'],
  ['PUT', '/profile'], ['POST', '/blink/context'], ['POST', '/blink/summary'], ['POST', '/blink/pushback'],
  ['POST', '/figma/answer'], ['POST', '/figma/decide'], ['POST', '/figma/override'], ['POST', '/figma/change-match'],
  ['POST', '/updates/check'], ['PATCH', '/updates/settings']
];
const OTHER = 'http://localhost:4173';

/** `luci serve` as a person runs it, with its output and the answers they type. */
async function serving(dir: string, options: Parameters<typeof fakeContext>[1] = {}, args: string[] = []) {
  const f = fakeContext(dir, options);
  const controller = new AbortController();
  const done = run(['serve', '--port', '0', ...args], { ...f.ctx, signal: controller.signal });
  await expect.poll(() => f.text()).toContain('Press Ctrl+C to stop.');
  const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(f.text())![1]);
  return { ...f, port, stop: async () => { controller.abort(); return done; } };
}
const connect = (bridge: { port: number }, origin?: string, headers?: Record<string, string>) =>
  request(bridge, 'POST', '/connect', { ...(origin === undefined ? {} : { origin }), ...(headers ? { headers } : {}) });

describe('luci serve: who may talk to it', () => {
  it('security 1: the test-only option for local pages is named in no other source file, so no command, variable or setting reaches it', () => {
    const naming: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes('testLocalPages')) naming.push(path.relative(PACKAGES, full).split(path.sep).join('/'));
      }
    };
    for (const pkg of fs.readdirSync(PACKAGES)) for (const sub of ['src', 'entrypoints']) if (fs.existsSync(path.join(PACKAGES, pkg, sub))) walk(path.join(PACKAGES, pkg, sub));
    expect(naming).toEqual(['cli/src/serve/bridge.ts']);
  });

  it("security 1: /connect gives the allowed app both keys, Luci's extension only its own, and everyone else nothing", async () => {
    const { bridge } = await project();
    const app = await connect(bridge, APP);
    expect(app.status).toBe(200);
    expect(Object.keys(app.json()).sort()).toEqual(['figmaToken', 'key']);
    expect(app.json().key).toMatch(/^[0-9a-f]{64}$/);
    expect(app.json().figmaToken).toBe(bridge.figmaToken);
    expect(app.headers['access-control-allow-origin']).toBe(APP);
    expect(app.headers['cache-control']).toBe('no-store');

    const extension = await connect(bridge, EXTENSION);
    expect(extension.status).toBe(200);
    expect(extension.json()).toEqual({ key: app.json().key });

    // No Origin (a program, not a page), another site, a sandboxed page, another extension
    for (const origin of [undefined, '', 'https://evil.example', 'null', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop']) {
      const res = await connect(bridge, origin);
      expect(res.status, String(origin)).toBe(403);
      expect(res.text, String(origin)).not.toContain(app.json().key);
      expect(res.headers['access-control-allow-origin'], String(origin)).toBeUndefined();
    }
    // What a plain form or image can send
    expect((await connect(bridge, APP, { 'x-luci': '' })).status).toBe(403);
    expect((await connect(bridge, APP, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await connect(bridge, APP, { host: `evil.example:${bridge.port}` })).status).toBe(403);
    expect((await request(bridge, 'GET', '/connect', { origin: APP })).status).toBe(404);
  });

  it('security 1: an extension built and loaded by hand gets the key only when its ID is allowed', async () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const { bridge } = await project([APP], { extensionIds: [id] });
    expect((await connect(bridge, `chrome-extension://${id}`)).status).toBe(200);
    expect((await connect(bridge, 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba')).status).toBe(403);
  });

  it('security 1: the key is new for each run and is in no file, log, script or other answer', async () => {
    const logged: string[] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const real = methods.map(m => console[m]);
    for (const m of methods) console[m] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      const { dir, bridge } = await project();
      const { key, figmaToken } = (await connect(bridge, APP)).json() as { key: string; figmaToken: string };
      for (const route of ['/toolbar.js', '/health', '/feedback', '/checks', '/tokens', '/design', '/spec', '/spec/settings', '/profile', '/figma', '/figma/questions', '/figma/diff', '/blink/context', '/blink/records', '/nothing']) {
        const res = await request(bridge, 'GET', route, { origin: APP });
        for (const secret of [key, figmaToken]) {
          expect(res.text, route).not.toContain(secret);
          expect(JSON.stringify(res.headers), route).not.toContain(secret);
        }
      }
      expect((await request(bridge, 'GET', '/toolbar.js')).text).not.toMatch(/FIGMA|TOKEN|KEY/);
      for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        const full = path.join(dir, file);
        if (!fs.statSync(full).isFile()) continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const secret of [key, figmaToken]) expect(text.includes(secret), file).toBe(false);
      }
      expect(JSON.stringify(bridge)).not.toContain(key);
      expect(logged.join('\n')).not.toContain(key);

      const again = await project();
      expect((await connect(again.bridge, APP)).json().key).not.toBe(key);
    } finally {
      methods.forEach((m, i) => { console[m] = real[i]!; });
    }
  });

  it('security 1: a local address nobody allowed gets 403 on every route, /health too, with one sentence and no project data', async () => {
    const { dir, bridge } = await project();
    fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.luci', 'design', 'x.design.md'), 'secret design', 'utf8');
    for (const [method, route] of [...READS.map(r => ['GET', r] as const), ...WRITES, ['POST', '/connect'] as const, ['POST', '/updates/apply'] as const, ['GET', '/nothing'] as const]) {
      const res = await request(bridge, method, route, { origin: OTHER });
      expect(res.status, `${method} ${route}`).toBe(403);
      expect(res.json(), `${method} ${route}`).toEqual(unknownAddress(OTHER));
    }
    expect(fs.existsSync(path.join(dir, '.luci', 'design', 'x.design.md'))).toBe(true);
    // The script and preflights answer as before
    expect((await request(bridge, 'GET', '/toolbar.js', { origin: OTHER })).status).toBe(200);
    const preflight = await request(bridge, 'OPTIONS', '/feedback', { origin: OTHER, headers: { 'access-control-request-method': 'POST' } });
    expect([preflight.status, preflight.text]).toEqual([204, '']);
    // The allowed address is exact: another port, host name or scheme is another address
    for (const origin of ['http://localhost', 'http://127.0.0.1:5173', 'http://[::1]:5173', 'https://localhost:5173', 'http://app.localhost:5173']) {
      expect((await request(bridge, 'GET', '/health', { origin })).status, origin).toBe(403);
    }
    expect((await request(bridge, 'GET', '/health', { origin: APP })).status).toBe(200);
  });

  it("security 7: another local address can't read Blink records", async () => {
    const { bridge } = await project();
    for (const route of ['/blink/records', '/blink/context']) {
      expect((await request(bridge, 'GET', route, { origin: APP })).status, route).toBe(200);
      const res = await request(bridge, 'GET', route, { origin: OTHER });
      expect([res.status, res.json()], route).toEqual([403, unknownAddress(OTHER)]);
    }
  });

  it('security 1: reads without an Origin still work, for the published extension and luci doctor', async () => {
    const { bridge } = await project([]);
    for (const route of ['/health', '/design', '/tokens', '/blink/records']) expect((await request(bridge, 'GET', route)).status, route).toBe(200);
    expect((await request(bridge, 'GET', '/design', { origin: EXTENSION })).status).toBe(200);
  });

  it('security 1: the list is read again when an unknown address asks, so allowing one needs no restart', async () => {
    const { dir, bridge } = await project([]);
    expect((await request(bridge, 'GET', '/health', { origin: APP })).status).toBe(403);
    setServe(dir, { allowedOrigins: [APP] });
    expect((await request(bridge, 'GET', '/health', { origin: APP })).status).toBe(200);
    expect((await connect(bridge, APP)).status).toBe(200);
    // A brain.json somebody is editing (not JSON for a moment) does not cut off an app that is connected
    fs.writeFileSync(path.join(dir, '.luci', 'brain.json'), '{ broken', 'utf8');
    expect((await request(bridge, 'GET', '/health', { origin: APP })).status).toBe(200);
    expect((await request(bridge, 'GET', '/health', { origin: OTHER })).status).toBe(403);
  });

  it('security 1: only exact addresses on this computer count in serve.allowedOrigins, and nothing in it breaks luci serve', async () => {
    const good = ['http://localhost:5173', 'https://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:5173', 'http://shop.localhost:5173', 'http://localhost'];
    const bad = [
      'http://localhost:5173/', 'http://localhost:6006/app', 'http://localhost:6007?x=1', 'http://localhost:6008#x', 'http://me:pw@localhost:6009',
      'http://localhost:*', 'http://*.localhost:6010', '*', 'http://*', 'null', '', 'localhost:6011', '//localhost:6012', 'HTTP://LOCALHOST:6013', 'http://localhost:80',
      'https://evil.example', 'http://localhost.evil.example', 'http://192.168.1.5:5173', 'http://0.0.0.0:5173', 'http://127.0.0.2:5173', 'ws://localhost:6014', 'file:///index.html',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'http://$(id).localhost:6015', 'http://a;id;.localhost:6016', 'http://`id`.localhost:6017',
      null, 5173, true, { origin: APP }, [APP]
    ];
    const { dir } = await project([...bad, ...good]);
    expect(readAllowedOrigins(dir)).toEqual(good);
    for (const serve of [{ allowedOrigins: bad }, { allowedOrigins: APP }, { allowedOrigins: null }, {}, null, 'x', [APP]]) {
      setServe(dir, serve);
      expect(readAllowedOrigins(dir), JSON.stringify(serve)).toEqual([]);
      const s = await serving(dir);
      expect((await request(s, 'GET', '/health')).status, JSON.stringify(serve)).toBe(200);
      expect((await request(s, 'GET', '/health', { origin: APP })).status, JSON.stringify(serve)).toBe(403);
      expect(await s.stop()).toBe(0);
    }
  });

  it('security 1: the first /connect from an unknown local address asks once in the terminal; yes saves it, without a restart', async () => {
    const { dir } = await project([]);
    const s = await serving(dir, { isTTY: true, answers: ['y'] });
    expect(s.text()).toContain('No app address allowed yet. Open your app and answer here, or run `luci toolbar allow <address>`.');
    expect(s.out.at(-1)).toBe("Your app and Luci's extension can connect. Other web pages can't read or change your project. Press Ctrl+C to stop.");
    // Reading is refused but asks nothing; only /connect asks, as Luci sends it
    await request(s, 'GET', '/health', { origin: APP });
    await connect(s, APP, { 'x-luci': '' });
    await connect(s, APP, { 'content-type': 'text/plain' });
    expect(s.asked).toEqual([]);
    expect((await connect(s, APP)).json()).toEqual(unknownAddress(APP));
    await expect.poll(() => s.out.at(-1)).toBe('Allowed. Saved in .luci/brain.json.');
    expect(s.asked).toEqual(['An app at http://localhost:5173 wants to connect to this project. Is it yours? [y/N] ']);
    expect(readAllowedOrigins(dir)).toEqual([APP]);
    expect((await connect(s, APP)).status).toBe(200);
    expect(s.asked).toHaveLength(1);
    await s.stop();
    // The next run knows it
    const again = await serving(dir, { isTTY: true });
    expect(again.text()).not.toContain('No app address allowed yet');
    expect((await connect(again, APP)).status).toBe(200);
    await again.stop();
  });

  it('security 1: Enter, no and anything unclear mean No, and the address is not asked about again in this run', async () => {
    for (const answer of ['', 'n', 'no', 'yep sure', 'ny', ' ']) {
      const { dir } = await project([]);
      const s = await serving(dir, { isTTY: true, answers: [answer, 'y'] });
      await connect(s, APP);
      await expect.poll(() => s.out.at(-1), { message: JSON.stringify(answer) }).toBe('Not allowed. To allow it later, run `luci toolbar allow http://localhost:5173`.');
      await connect(s, APP);
      await new Promise(r => setTimeout(r, 50));
      expect(s.asked, JSON.stringify(answer)).toHaveLength(1);
      expect(readAllowedOrigins(dir), JSON.stringify(answer)).toEqual([]);
      await s.stop();
    }
  });

  it('security 1: one question at a time, also with two tabs and two addresses', async () => {
    const { dir } = await project([]);
    const f = fakeContext(dir, { isTTY: true });
    const answer: ((line: string) => void)[] = [];
    const asked: string[] = [];
    const controller = new AbortController();
    const done = run(['serve', '--port', '0'], { ...f.ctx, ask: q => { asked.push(q); return new Promise<string>(r => answer.push(r)); }, signal: controller.signal });
    await expect.poll(() => f.text()).toContain('Press Ctrl+C to stop.');
    const s = { port: Number(/127\.0\.0\.1:(\d+)/.exec(f.text())![1]) };
    const third = 'http://shop.localhost:5173';
    for (const origin of [APP, APP, OTHER, third, OTHER]) await connect(s, origin);
    expect(asked).toHaveLength(1);
    answer.shift()!('n');
    await expect.poll(() => asked.length).toBe(2);
    expect(asked[1]).toContain(OTHER);
    // Allowed from another terminal meanwhile: that question is not needed any more
    expect(await run(['toolbar', 'allow', third], fakeContext(dir).ctx)).toBe(0);
    answer.shift()!('YES');
    await expect.poll(() => readAllowedOrigins(dir)).toEqual([third, OTHER]);
    await new Promise(r => setTimeout(r, 50));
    expect(asked).toHaveLength(2);
    controller.abort();
    expect(await done).toBe(0);
  });

  it('security 1: nothing is asked when stdin is not a terminal, nor saved after luci serve stopped', async () => {
    const { dir } = await project([]);
    const piped = await serving(dir, { isTTY: false, answers: ['y'] });
    await connect(piped, APP);
    await new Promise(r => setTimeout(r, 50));
    expect(piped.asked).toEqual([]);
    await piped.stop();

    const f = fakeContext(dir, { isTTY: true });
    let answer: ((line: string) => void) | undefined;
    const controller = new AbortController();
    const done = run(['serve', '--port', '0'], { ...f.ctx, ask: () => new Promise<string>(r => { answer = r; }), signal: controller.signal });
    await expect.poll(() => f.text()).toContain('Press Ctrl+C to stop.');
    await connect({ port: Number(/127\.0\.0\.1:(\d+)/.exec(f.text())![1]) }, APP);
    await expect.poll(() => answer).toBeDefined();
    controller.abort();
    expect(await done).toBe(0);
    answer!('y');
    await new Promise(r => setTimeout(r, 50));
    expect(readAllowedOrigins(dir)).toEqual([]);
    expect(f.out.at(-1)).toBe('Stopped.');
  });

  it('security 1: an Origin is only printed as an address: no command, colour code or line break reaches the terminal', async () => {
    const { dir } = await project([]);
    const s = await serving(dir, { isTTY: true, answers: ['n', 'n', 'n', 'n', 'n', 'n'] });
    for (const origin of ['http://$(id).localhost:1', 'http://a;id;.localhost:1', 'http://`id`.localhost:1', 'http://a&id.localhost:1', "http://a'b.localhost:1", 'http://\u00a0x.localhost:1', 'http://*.localhost:1']) {
      const res = await connect(s, origin);
      expect(res.status, origin).toBe(403);
      expect(res.text, origin).not.toContain('toolbar allow');
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
    expect(s.asked).toEqual([]);
    // Whatever else an Origin carries, only the address itself is shown
    expect((await connect(s, 'http://me:secret@LOCALHOST:5173/path?q#h')).json()).toEqual(unknownAddress(APP));
    await expect.poll(() => s.asked).toEqual(['An app at http://localhost:5173 wants to connect to this project. Is it yours? [y/N] ']);
    await s.stop();
  });

  it('security 1: luci toolbar allow saves an address on this computer, and refuses everything else', async () => {
    const { dir } = await project([OTHER, 'https://evil.example']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const before = JSON.parse(fs.readFileSync(path.join(dir, '.luci', 'brain.json'), 'utf8')) as Record<string, unknown>;
    // From a folder inside the project, copied from the browser with its slash; twice is fine
    for (const typed of [APP, `${APP}/`]) {
      const f = fakeContext(path.join(dir, 'src'));
      expect(await run(['toolbar', 'allow', typed], f.ctx)).toBe(0);
      expect(f.text()).toBe('Allowed. Saved in .luci/brain.json.');
    }
    const after = JSON.parse(fs.readFileSync(path.join(dir, '.luci', 'brain.json'), 'utf8')) as Record<string, unknown>;
    // Everything else in the file is as it was, also what Luci ignores
    expect(after).toEqual({ ...before, serve: { allowedOrigins: [OTHER, 'https://evil.example', APP] } });

    const text = fs.readFileSync(path.join(dir, '.luci', 'brain.json'), 'utf8');
    for (const args of [['https://evil.example'], ['http://192.168.1.5:5173'], ['null'], ['*'], ['http://localhost:5173/shop'], ['http://*.localhost:3000'], ['localhost:5173'], ['http://me:pw@localhost:5173'], [], [APP, OTHER], ['--dry-run', APP]]) {
      const f = fakeContext(dir);
      expect(await run(['toolbar', 'allow', ...args], f.ctx), args.join(' ')).toBe(1);
      expect(f.errors(), args.join(' ')).toContain('Usage: luci toolbar');
      expect(f.text(), args.join(' ')).toBe('');
    }
    expect(fs.readFileSync(path.join(dir, '.luci', 'brain.json'), 'utf8')).toBe(text);

    const bare = fakeContext(tempProject());
    expect(await run(['toolbar', 'allow', APP], bare.ctx)).toBe(1);
    expect(bare.errors()).toContain('Run `luci init` first.');
  });

  it('security 1: luci init and luci update keep serve.allowedOrigins', async () => {
    const { dir } = await project([APP]);
    for (const args of [['update'], ['init', '--yes']]) {
      expect(await run(args, fakeContext(dir).ctx), args.join(' ')).toBe(0);
      expect(readAllowedOrigins(dir), args.join(' ')).toEqual([APP]);
    }
  });

  it('security 1: the help names both ways in', async () => {
    const f = fakeContext(tempProject());
    await run(['help'], f.ctx);
    expect(f.text().replace(/\s+/g, ' ')).toContain("The app address you allowed and Luci's extension from the Chrome Web Store can connect. Other web pages can't read or change your project.");
    expect(f.text()).not.toMatch(/answers only|can reach it/);
    expect(f.text()).toContain('allow <address> lets your app connect to this project.');
  });

  it('security 1: the last line also names an extension you allowed', async () => {
    const { dir } = await project([APP]);
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const s = await serving(dir, {}, ['--allow-extension', id]);
    expect(s.out.at(-1)).toBe(`Your app and Luci's extension can connect (also the extension you allowed: ${id}). Other web pages can't read or change your project. Press Ctrl+C to stop.`);
    expect(await s.stop()).toBe(0);
  });

  it('security 1: no command, environment variable or setting turns the test-only option on', async () => {
    const { dir } = await project([]);
    setServe(dir, { allowedOrigins: [], testLocalPages: true });
    const names = ['testLocalPages', 'TEST_LOCAL_PAGES', 'LUCI_TEST_LOCAL_PAGES'];
    for (const n of names) process.env[n] = '1';
    try {
      const s = await serving(dir);
      expect((await request(s, 'GET', '/health', { origin: APP })).status).toBe(403);
      await s.stop();
      for (const flag of ['--testLocalPages', '--test-local-pages']) {
        const f = fakeContext(dir);
        expect(await run(['serve', flag], f.ctx)).toBe(1);
        expect(f.errors()).toContain('Unknown option');
      }
    } finally {
      for (const n of names) delete process.env[n];
    }
  });

  it('security 1: every write needs the key of this run; without it nothing is saved', async () => {
    const { dir, bridge } = await project();
    const old = (await connect((await project()).bridge, APP)).json().key as string;
    const key = (await connect(bridge, APP)).json().key as string;
    const wrong = [undefined, '', 'x', old, key.slice(0, -1), `${key}0`, key.toUpperCase() === key ? 'x' : key.toUpperCase(), `${key}, ${key}`];
    const before = fs.readdirSync(path.join(dir, '.luci'), { recursive: true, encoding: 'utf8' }).sort();
    for (const [method, route] of WRITES) {
      for (const sent of wrong) {
        const res = await request(bridge, method, route, { origin: APP, headers: sent === undefined ? {} : { 'x-luci-key': sent } });
        expect([res.status, res.json()], `${method} ${route} ${sent}`).toEqual([403, { error: 'Luci restarted. Reload this page.', code: 'key' }]);
      }
      // A program on this computer without an Origin can't get the key, so it can't write either
      expect((await request(bridge, method, route)).status, `${method} ${route}`).toBe(403);
    }
    expect(fs.readdirSync(path.join(dir, '.luci'), { recursive: true, encoding: 'utf8' }).sort()).toEqual(before);
    const body = { fileName: 'example-com.component.card.design.md', markdown: '# Card' };
    const saved = await request(bridge, 'POST', '/design', { origin: APP, body, headers: { 'x-luci-key': key } });
    expect(saved.json().code).toBeUndefined();
    expect(saved.status).not.toBe(403);
    // The key opens nothing for an address that isn't allowed, and the Figma key is still needed
    expect((await request(bridge, 'POST', '/design', { origin: OTHER, body, headers: { 'x-luci-key': key } })).json()).toEqual(unknownAddress(OTHER));
    const figma = await request(bridge, 'POST', '/figma/decide', { origin: APP, body: { action: 'accept' }, headers: { 'x-luci-key': key } });
    expect([figma.status, figma.json()]).toEqual([403, { error: 'Figma diff decisions require the toolbar token.' }]);
    // Reads need no key
    for (const route of READS.filter(r => !r.endsWith('.md'))) expect((await request(bridge, 'GET', route, { origin: APP })).status, route).toBe(200);
  });

  it('security 1: the published extension keeps its four writes without a key, from an allowed extension ID only', async () => {
    const { bridge } = await project();
    const key = (await connect(bridge, EXTENSION)).json().key as string;
    const four = ['POST /design', 'POST /rule', 'POST /updates/check', 'PATCH /updates/settings'];
    for (const [method, route] of WRITES) {
      const name = `${method} ${route}`;
      const without = await request(bridge, method, route, { origin: EXTENSION });
      const refusedForKey = without.status === 403 && without.json().code === 'key';
      expect(refusedForKey, name).toBe(!four.includes(name));
      // An old key is refused there too, so the new extension notices a restart
      expect((await request(bridge, method, route, { origin: EXTENSION, headers: { 'x-luci-key': 'old' } })).json().code, name).toBe('key');
      expect((await request(bridge, method, route, { origin: EXTENSION, headers: { 'x-luci-key': key } })).json().code, name).not.toBe('key');
      expect((await request(bridge, method, route, { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' })).status, name).toBe(403);
    }
  });

  it('security 1: POST /updates/apply runs nothing and says where updates start, also to an old toolbar or extension', async () => {
    const { bridge } = await project();
    const bin = tempProject({});
    const ran = path.join(bin, 'ran');
    for (const name of ['npm', 'pnpm', 'npx']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${bin}${path.delimiter}${realPath}`;
    try {
      for (const origin of [APP, EXTENSION]) {
        const res = await request(bridge, 'POST', '/updates/apply', { origin });
        expect([res.status, res.json()]).toEqual([200, { ok: false, command: 'luci upgrade', message: 'Updates start in your terminal. Run `luci upgrade`.' }]);
      }
    } finally {
      process.env['PATH'] = realPath;
    }
    expect(fs.existsSync(ran)).toBe(false);
    // Nothing in the bridge can start an upgrade any more
    expect(fs.readFileSync(path.join(PACKAGES, 'cli/src/serve/bridge.ts'), 'utf8')).not.toMatch(/runCliUpgrade|upgradeRunner/);
  });

  it('security 1: the terminal answer is the line typed after the question; Ctrl+D and stopping mean none', async () => {
    const terminal = () => {
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true });
      let shown = '';
      output.on('data', c => { shown += String(c); });
      return { input, output, shown: () => shown };
    };
    const never = new AbortController().signal;
    const t = terminal();
    const read = terminalAnswers(t.input, t.output, () => true);
    // Typed while nobody asked anything: no answer to the question that comes later
    t.input.write('y\ny\n');
    const first = read('Yours? ', never);
    await expect.poll(t.shown).toBe('Yours? ');
    t.input.write('n\n');
    expect(await first).toBe('n');
    const second = read('And this? ', never);
    await expect.poll(t.shown).toBe('Yours? And this? ');
    t.input.write('y\n');
    expect(await second).toBe('y');

    // luci serve stops with the question open
    const stop = new AbortController();
    const open = read('Third? ', stop.signal);
    await expect.poll(t.shown).toContain('Third? ');
    stop.abort();
    expect(await open).toBe('');
    // Ctrl+D ends the input: No now, and nobody can answer later
    const last = read('Fourth? ', never);
    await expect.poll(t.shown).toContain('Fourth? ');
    t.input.end();
    expect(await last).toBe('');
    expect(await read('Fifth? ', never)).toBeNull();
    expect(t.shown()).not.toContain('Fifth');

    // In the background, or with the output in a file, nobody can answer: nothing is read or printed
    const b = terminal();
    expect(await terminalAnswers(b.input, b.output, () => false)('Q ', never)).toBeNull();
    expect(await terminalAnswers(b.input, Object.assign(b.output, { isTTY: false }), () => true)('Q ', never)).toBeNull();
    expect([b.shown(), b.input.listenerCount('data')]).toEqual(['', 0]);
  });

  it('localAddress: what counts as an address on this computer', () => {
    expect(localAddress('http://localhost:5173/')).toBe(APP);
    expect(localAddress('http://LOCALHOST:80')).toBe('http://localhost');
    expect(localAddress('http://localhost:5173/x')).toBeNull();
    expect(localAddress('https://example.com')).toBeNull();
    expect(localAddress('')).toBeNull();
  });
});
