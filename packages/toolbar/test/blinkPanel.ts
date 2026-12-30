/// <reference lib="dom" />
/** Open the Blink panel and read the result, the way every test file does it. */
import { expect } from 'vitest';
import type { Page } from 'playwright';

/**
 * Open the Blink panel, or close it: the toolbar's Blink button. A page with only the On spec UI on it (no
 * dev toolbar) goes through its handle, `window.__handle`, as the toolbar does.
 */
export async function clickBlink(page: Page): Promise<void> {
  if ((await page.locator('luci-feedback, luci-layout, luci-toolbar').count()) > 0) await page.locator('[data-action="blink"]').click();
  else await page.evaluate(() => (window as unknown as { __handle: { toggle(): void } }).__handle.toggle());
}

/** What the result says now, also once its pill was opened or dismissed (what a screen reader hears). */
export const resultText = async (page: Page): Promise<string> => ((await page.locator('[data-part="pill-live"]').textContent()) ?? '').trim();

/** Wait until there is a result to show. */
export async function waitForResult(page: Page, timeout = 5_000): Promise<void> {
  await expect.poll(async () => ((await page.locator('[data-part="pill-live"]').count()) > 0 ? resultText(page) : ''), { timeout }).toMatch(/[^…]$/);
}
