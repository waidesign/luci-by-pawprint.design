export interface WaitForLuciServerOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * Poll `${bridgeUrl}/health` until it responds with `{ ok: true }` before navigating
 * so Playwright assertions never race against bridge startup under full-suite load.
 */
export async function waitForLuciServer(bridgeUrl: string, options: WaitForLuciServerOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `${bridgeUrl.replace(/\/$/, '')}/health`;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        const data = (await res.json()) as { ok?: unknown };
        if (data?.ok === true) return;
      }
      lastError = new Error(`Unexpected /health status ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Luci server at ${healthUrl} did not become ready within ${timeoutMs}ms${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}
