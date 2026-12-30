import { describe, expect, it } from 'vitest';
import { bridgeWriter, createViewportControl, localBridgeUrl, pickToolbarFrame, type DebuggerApi } from '../src/background-core.js';

/** A fake chrome.debugger that behaves like Chrome's: commands fail unless attached. */
function fakeDebugger() {
  const attached = new Set<number>();
  const calls: string[] = [];
  const api: DebuggerApi = {
    async attach({ tabId }) {
      calls.push(`attach ${tabId}`);
      if (attached.has(tabId)) throw new Error('Another debugger is already attached to the tab with id: ' + tabId);
      attached.add(tabId);
    },
    async detach({ tabId }) {
      calls.push(`detach ${tabId}`);
      if (!attached.delete(tabId)) throw new Error('Debugger is not attached to the tab with id: ' + tabId);
    },
    async sendCommand({ tabId }, method) {
      calls.push(`${method} ${tabId}`);
      if (!attached.has(tabId)) throw new Error('Debugger is not attached to the tab with id: ' + tabId);
      return {};
    }
  };
  return { api, attached, calls };
}

describe('background worker (B-39)', () => {
  it('attaches again after Chrome detaches the debugger mid-emulation', async () => {
    const d = fakeDebugger();
    const viewport = createViewportControl(d.api, async () => true);
    await viewport.set(7, 375);
    expect(d.attached.has(7)).toBe(true);

    // The person presses Cancel on Chrome's "debugging this browser" bar: Chrome detaches, onDetach fires
    d.attached.delete(7);
    viewport.forget(7);

    d.calls.length = 0;
    await viewport.set(7, 768);
    expect(d.calls).toEqual(['attach 7', 'Emulation.setDeviceMetricsOverride 7']);
    await viewport.set(7, null);
    expect(d.attached.has(7)).toBe(false);
  });

  it('recovers even when onDetach was missed: the failed command forgets the tab', async () => {
    const d = fakeDebugger();
    const viewport = createViewportControl(d.api, async () => true);
    await viewport.set(3, 375);
    d.attached.delete(3); // detached without an event reaching this worker
    await expect(viewport.set(3, 768)).rejects.toThrow(/not attached/);
    await viewport.set(3, 768);
    expect(d.attached.has(3)).toBe(true);
  });

  it('puts the width back after a worker restart, and reuses a debugger still attached', async () => {
    const d = fakeDebugger();
    await d.api.attach({ tabId: 5 }, '1.3'); // attached by the worker before it restarted
    const fresh = createViewportControl(d.api, async () => true);
    await fresh.set(5, 400); // "already attached" is not an error
    await fresh.set(5, null);
    expect(d.attached.has(5)).toBe(false);

    await d.api.attach({ tabId: 6 }, '1.3');
    const restarted = createViewportControl(d.api, async () => true);
    await restarted.set(6, null); // does not remember the tab, still clears and detaches
    expect(d.calls.slice(-2)).toEqual(['Emulation.clearDeviceMetricsOverride 6', 'detach 6']);
    expect(d.attached.has(6)).toBe(false);
  });

  it('accepts only luci serve on this computer as the bridge', () => {
    expect(localBridgeUrl('http://127.0.0.1:4545')).toBe('http://127.0.0.1:4545');
    expect(localBridgeUrl('http://localhost:4546/')).toBe('http://localhost:4546');
    expect(localBridgeUrl(' http://[::1]:4545 ')).toBe('http://[::1]:4545');
    for (const bad of ['https://example.com', 'https://evil.example.com:4545', 'http://192.168.1.5:4545', 'http://127.0.0.1.evil.com:4545',
      'http://user:pw@127.0.0.1:4545', 'http://127.0.0.1:4545/steal', 'file:///C:/', 'javascript:alert(1)', '4545', '', undefined, 42]) {
      expect(localBridgeUrl(bad), String(bad)).toBeNull();
    }
  });

  it('targets Storybook preview canvas iframe when present, and top frame otherwise', () => {
    expect(pickToolbarFrame([
      { frameId: 0, result: false },
      { frameId: 42, result: true }
    ])).toBe(42);
    // Standalone iframe.html (top frame itself is Storybook canvas) -> null so we inject into top frame
    expect(pickToolbarFrame([{ frameId: 0, result: true }])).toBeNull();
    // Normal website -> null
    expect(pickToolbarFrame([{ frameId: 0, result: false }, { frameId: 7, result: false }])).toBeNull();
    expect(pickToolbarFrame([])).toBeNull();
    expect(pickToolbarFrame(undefined)).toBeNull();
  });
});

describe('writes to luci serve, from the background worker', () => {
  /** A fake `luci serve`: what it was sent, and its answers. */
  function fakeServe(answer: (route: string, key: string | undefined) => [number, unknown]) {
    const sent: { url: string; key: string | undefined }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string> | undefined)?.['x-luci-key'];
      sent.push({ url, key });
      const [status, body] = answer(new URL(url).pathname, key);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return { sent, fetchImpl };
  }
  const base = 'http://127.0.0.1:4545';

  it('security 1: sends the key, and after a restart of luci serve asks once for the new one', async () => {
    let key = 'k1';
    const s = fakeServe((route, sent) => (route === '/connect' ? [200, { key }] : sent === key ? [201, { path: 'x' }] : [403, { error: 'Luci restarted. Reload this page.', code: 'key' }]));
    const write = bridgeWriter(s.fetchImpl);
    expect((await write(base, 'POST', '/design', {})).status).toBe(201);
    key = 'k2';
    const res = await write(base, 'POST', '/rule', {});
    expect([res.status, await res.text()]).toEqual([201, '{"path":"x"}']);
    expect(s.sent.map(x => `${new URL(x.url).pathname} ${x.key ?? ''}`.trim())).toEqual(['/connect', '/design k1', '/rule k1', '/connect', '/rule k2']);
  });

  it('security 1: an older luci serve has no /connect (404) and gets the write without a key', async () => {
    const s = fakeServe(route => (route === '/connect' ? [404, { error: 'Not found.' }] : [201, { path: 'x' }]));
    const write = bridgeWriter(s.fetchImpl);
    expect((await write(base, 'POST', '/design', {})).status).toBe(201);
    expect((await write(base, 'POST', '/rule', {})).status).toBe(201);
    expect(s.sent.map(x => [new URL(x.url).pathname, x.key])).toEqual([['/connect', undefined], ['/design', undefined], ['/rule', undefined]]);
  });

  it("security 1: a build whose ID isn't allowed gets luci serve's own sentence; another port has its own key", async () => {
    const s = fakeServe(() => [403, { error: 'Luci only answers its own browser extension.' }]);
    const res = await bridgeWriter(s.fetchImpl)(base, 'POST', '/design', {});
    expect([res.status, await res.json()]).toEqual([403, { error: 'Luci only answers its own browser extension.' }]);
    expect(s.sent).toHaveLength(1);

    const keys: Record<string, string> = { '4545': 'a', '4546': 'b' };
    const sent: string[] = [];
    const write = bridgeWriter((async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === '/connect') return new Response(JSON.stringify({ key: keys[u.port] }));
      sent.push(`${u.port} ${(init!.headers as Record<string, string>)['x-luci-key']}`);
      return new Response('{}');
    }) as typeof fetch);
    await write(base, 'POST', '/design', {});
    await write('http://127.0.0.1:4546', 'POST', '/design', {});
    await write(base, 'POST', '/design', {});
    expect(sent).toEqual(['4545 a', '4546 b', '4545 a']);
  });
});
