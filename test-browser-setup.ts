import { chromium, type BrowserServer } from 'playwright';
import type { TestProject } from 'vitest/node';

export const BROWSER_WORKERS = 3;

declare module 'vitest' {
  export interface ProvidedContext {
    luciBrowserEndpoints?: string[];
  }
}

/** Launch one shared Chromium server per browser worker and tear them down when done. */
export default async function setupBrowserPool(project: TestProject): Promise<() => Promise<void>> {
  const servers: BrowserServer[] = await Promise.all(
    Array.from({ length: BROWSER_WORKERS }, () => chromium.launchServer())
  );
  project.provide('luciBrowserEndpoints', servers.map(s => s.wsEndpoint()));
  return async () => {
    await Promise.allSettled(servers.map(s => s.close()));
  };
}
