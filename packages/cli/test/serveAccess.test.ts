/**
 * Who may talk to `luci serve` (brief 12): the app addresses the person allowed and Luci's extension.
 * These tests start the bridge as `luci serve` does, without the helper the other tests use.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { LUCI_EXTENSION_IDS, startBridge, type Bridge, type BridgeOptions } from '../src/serve/bridge.js';
import { tempProject } from './helpers.js';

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
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : JSON.stringify(options.body ?? {});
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
});
