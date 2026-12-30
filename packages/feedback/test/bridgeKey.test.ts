/**
 * The toolbar's side of `luci serve`'s key: asked for once, kept in the backend, and after a restart
 * asked for once more. Real HTTP servers, so what is sent is what a browser would send.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bridgeBackend } from '../src/backend.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

interface Seen { method: string; url: string; key: string | undefined; figma: string | undefined }
type Answer = [status: number, body: unknown];

/** A stand-in for `luci serve` that records what it is asked. */
async function fakeServe(answer: (seen: Seen) => Answer, port = 0) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const header = (name: string) => req.headers[name] as string | undefined;
    const one = { method: req.method!, url: req.url!, key: header('x-luci-key'), figma: header('x-luci-figma-token') };
    seen.push(one);
    req.resume().on('end', () => {
      const [status, body] = answer(one);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  const close = () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
  cleanups.push(close);
  const count = (url: string) => seen.filter(s => s.url === url).length;
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, count, close };
}
const oldKey: Answer = [403, { error: 'Luci restarted. Reload this page.', code: 'key' }];
const role = { role: 'Designer', saved: true };

describe("the key of luci serve, in the toolbar's backend", () => {
  it('security 1: asks for the key once and sends it with every write, never with a read or in the address', async () => {
    const s = await fakeServe(({ url }) => (url === '/connect' ? [200, { key: 'k1', figmaToken: 'f1' }] : [200, url === '/feedback' ? { items: [] } : role]));
    const b = bridgeBackend(s.url);
    await b.list();
    await Promise.all([b.setUserRole!('Designer'), b.setUserRole!('Developer'), b.remove('P1-A1')]);
    await b.answerFigmaQuestion!({ questionId: 'q', optionId: 'o' });
    expect(s.count('/connect')).toBe(1);
    for (const r of s.seen.filter(x => x.url !== '/connect')) {
      expect(r.key, r.url).toBe(r.method === 'GET' ? undefined : 'k1');
      expect(r.figma, r.url).toBe(r.url === '/figma/answer' ? 'f1' : undefined);
    }
    expect(s.seen.map(x => x.url).join(' ')).not.toMatch(/k1|f1/);
    expect(JSON.stringify(b)).not.toMatch(/k1|f1/);
  });

  it('security 1: an old key leads to exactly one new key and one more try, also for writes at the same moment', async () => {
    let key = 'k1';
    const s = await fakeServe(({ url, key: sent }) => (url === '/connect' ? [200, { key, figmaToken: `f-${key}` }] : sent === key ? [200, role] : oldKey));
    const b = bridgeBackend(s.url);
    await b.setUserRole!('Designer');
    key = 'k2';
    s.seen.length = 0;
    await Promise.all(Array.from({ length: 5 }, () => b.setUserRole!('Designer')));
    expect(s.count('/connect')).toBe(1);
    expect(s.seen.filter(x => x.key === 'k1')).toHaveLength(5);
    expect(s.seen.filter(x => x.key === 'k2')).toHaveLength(5);
    // The Figma key is new after a restart too
    key = 'k3';
    s.seen.length = 0;
    await b.answerFigmaQuestion!({ questionId: 'q', optionId: 'o' });
    expect(s.seen.filter(x => x.url === '/figma/answer').map(x => [x.key, x.figma])).toEqual([['k2', 'f-k2'], ['k3', 'f-k3']]);
  });

  it('security 1: a key that is refused again is reported, not tried in a loop', async () => {
    const s = await fakeServe(({ url }) => (url === '/connect' ? [200, { key: 'never right' }] : oldKey));
    const b = bridgeBackend(s.url);
    const error = await b.setUserRole!('Designer').then(() => null, (e: Error & { code?: string }) => e);
    expect([error?.message, error?.code]).toEqual(['Luci restarted. Reload this page.', 'key']);
    expect([s.count('/connect'), s.count('/profile')]).toEqual([2, 2]);
    // Another refusal has nothing to do with the key: no second try
    const t = await fakeServe(({ url }) => (url === '/connect' ? [200, { key: 'k' }] : [403, { error: 'Figma answers require the toolbar token.' }]));
    await expect(bridgeBackend(t.url).answerFigmaQuestion!({ questionId: 'q', optionId: 'o' })).rejects.toThrow('Figma answers require the toolbar token.');
    expect([t.count('/connect'), t.count('/figma/answer')]).toEqual([1, 1]);
  });

  it('security 1: an address that is not allowed (any more) shows the sentence of luci serve, and asks again on the next write', async () => {
    let allowed = false;
    const refusal = "Luci doesn't know this address yet: http://localhost:5173. If it's your app, run `luci toolbar allow http://localhost:5173` in your project.";
    const s = await fakeServe(({ url }) => (!allowed ? [403, { error: refusal }] : url === '/connect' ? [200, { key: 'k' }] : [200, role]));
    const b = bridgeBackend(s.url);
    await expect(b.setUserRole!('Designer')).rejects.toThrow(refusal);
    expect(s.count('/profile')).toBe(0);
    allowed = true;
    expect(await b.setUserRole!('Designer')).toEqual(role);
  });

  it('security 1: an older luci serve (404 on /connect) gets writes without a key, and a newer one started later gets the key', async () => {
    const old = await fakeServe(({ url }) => (url === '/connect' ? [404, { error: 'Not found.' }] : [200, role]));
    const b = bridgeBackend(old.url, undefined, 'from the old script');
    await b.setUserRole!('Designer');
    await b.answerFigmaQuestion!({ questionId: 'q', optionId: 'o' });
    expect(old.count('/connect')).toBe(1);
    expect(old.seen.filter(x => x.url !== '/connect').map(x => [x.key, x.figma])).toEqual([[undefined, undefined], [undefined, 'from the old script']]);
    await old.close();
    const now = await fakeServe(({ url, key }) => (url === '/connect' ? [200, { key: 'k' }] : key === 'k' ? [200, role] : oldKey), Number(new URL(old.url).port));
    await b.setUserRole!('Designer');
    expect(now.seen.map(x => [x.url, x.key])).toEqual([['/profile', undefined], ['/connect', undefined], ['/profile', 'k']]);
  });

  it('security 1: luci serve stopped: the write fails with today\'s message, and works once it runs again', async () => {
    const first = await fakeServe(({ url, key }) => (url === '/connect' ? [200, { key: 'k1' }] : key === 'k1' ? [200, role] : oldKey));
    const b = bridgeBackend(first.url);
    await b.setUserRole!('Designer');
    await first.close();
    await expect(b.setUserRole!('Designer')).rejects.toThrow(/not reachable/);
    await fakeServe(({ url, key }) => (url === '/connect' ? [200, { key: 'k2' }] : key === 'k2' ? [200, role] : oldKey), Number(new URL(first.url).port));
    expect(await b.setUserRole!('Designer')).toEqual(role);
  });
});
