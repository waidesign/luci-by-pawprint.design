/**
 * The key `luci serve` makes at each start. The toolbar and the extension ask for it with
 * `POST /connect` and keep it in a closure: never on `window`, in storage or in a message to the page.
 */

export interface BridgeAccess {
  /** Undefined with an older `luci serve`, which has no `/connect` and asks for no key. */
  key?: string;
  /** For answering Figma questions: the app's toolbar gets it, the extension does not. */
  figmaToken?: string;
}

/** Ask `luci serve` for the key. Throws its answer when this address may not have it. */
export async function askForKey(url: string, fetchImpl: typeof fetch): Promise<BridgeAccess> {
  const res = await fetchImpl(`${url}/connect`, {
    method: 'POST',
    headers: { 'x-luci': '1', 'content-type': 'application/json' },
    body: '{}'
  });
  const data = await res.json().catch(() => ({})) as { key?: unknown; figmaToken?: unknown; error?: string };
  if (res.status === 403) throw new Error(data.error ?? `Luci answered ${res.status}.`);
  if (!res.ok) return {};
  return {
    ...(typeof data.key === 'string' ? { key: data.key } : {}),
    ...(typeof data.figmaToken === 'string' ? { figmaToken: data.figmaToken } : {})
  };
}

/** The key, asked for once and kept for the following writes. After a failed try, the next write asks again. */
export function bridgeKey(url: string, fetchImpl: typeof fetch): () => Promise<BridgeAccess> {
  let access: Promise<BridgeAccess> | null = null;
  return () => {
    if (!access) {
      const asked = askForKey(url, fetchImpl);
      access = asked;
      asked.catch(() => { if (access === asked) access = null; });
    }
    return access;
  };
}
