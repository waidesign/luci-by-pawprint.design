/**
 * The key `luci serve` makes at each start. The toolbar and the extension ask for it with
 * `POST /connect` and keep it in a closure: never on `window`, in storage or in a message to the page.
 */

export interface BridgeAccess {
  /** Undefined with an older `luci serve`, which has no `/connect` and asks for no key. */
  key?: string;
  /** For answering Figma questions: the app's toolbar gets it, the extension does not. */
  figmaToken?: string;
  /** `luci serve`'s answer when this address may not connect. */
  refused?: Response;
}

/** Ask `luci serve` for the key. From an app address the project doesn't know yet, this makes it ask the person. */
export async function askForKey(url: string, fetchImpl: typeof fetch): Promise<BridgeAccess> {
  const res = await fetchImpl(`${url}/connect`, {
    method: 'POST',
    headers: { 'x-luci': '1', 'content-type': 'application/json' },
    body: '{}'
  });
  if (res.status === 403) return { refused: res };
  if (!res.ok) return {};
  const data = await res.json().catch(() => ({})) as { key?: unknown; figmaToken?: unknown };
  return {
    ...(typeof data.key === 'string' ? { key: data.key } : {}),
    ...(typeof data.figmaToken === 'string' ? { figmaToken: data.figmaToken } : {})
  };
}

/** Whether `luci serve` refused a write for its key: it restarted since the key was handed out. */
async function isOldKey(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const data = await res.clone().json().catch(() => ({})) as { code?: unknown };
  return data.code === 'key';
}

export interface KeyedWrites {
  /** Ask for the key now, so the first write does not wait for it. */
  prepare(): void;
  /** Send a write with the key. After an old key it is sent once more with a new one, never a third time. */
  send(write: (access: BridgeAccess) => Promise<Response>): Promise<Response>;
}

export function keyedWrites(url: string, fetchImpl: typeof fetch): KeyedWrites {
  let access: Promise<BridgeAccess> | null = null;
  const forget = (old: Promise<BridgeAccess>) => { if (access === old) access = null; };
  /** Asked for once and shared; after a failure or a refusal, the next write asks again. */
  const current = () => {
    if (!access) {
      const asked = askForKey(url, fetchImpl);
      access = asked;
      asked.then(a => { if (a.refused) forget(asked); }, () => forget(asked));
    }
    return access;
  };
  const once = async (used: Promise<BridgeAccess>, write: (access: BridgeAccess) => Promise<Response>) => {
    const got = await used;
    return got.refused ? got.refused.clone() : write(got);
  };
  return {
    prepare() { void current().catch(() => undefined); },
    async send(write) {
      const used = current();
      const res = await once(used, write);
      if (!await isOldKey(res)) return res;
      // Writes refused at the same moment share the one new key
      forget(used);
      return once(current(), write);
    }
  };
}
