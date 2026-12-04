/**
 * Non-destructive before/after computed-style peek helpers (v0.6/v0.9).
 * Shared by Feedback After-Edit Blink and On spec Changes rows.
 */
export const BLINK_PEEK_ATTR = 'data-luci-blink-peek';

export interface StyleChange {
  before: string;
  after: string;
}

export interface PeekRestore {
  el: HTMLElement;
  hadAttr: boolean;
  prevStyleAttr: string | null;
}

/**
 * Temporarily apply pre-edit computed style values onto `el` so the user can visually blink
 * between Before and After on the live page. Returns a token that cleanly restores the original
 * `style` attribute with zero residue.
 */
export function applyBeforePeek(
  el: Element,
  changedStyles: Readonly<Record<string, StyleChange>>
): PeekRestore | null {
  if (!(el instanceof HTMLElement)) return null;
  const entries = Object.entries(changedStyles);
  if (!entries.length) return null;
  const hadAttr = el.hasAttribute('style');
  const prevStyleAttr = el.getAttribute('style');
  el.setAttribute(BLINK_PEEK_ATTR, 'before');
  for (const [prop, { before }] of entries) {
    if (before) el.style.setProperty(prop, before, 'important');
  }
  return { el, hadAttr, prevStyleAttr };
}

/** Cleanly undo `applyBeforePeek`, restoring the element's exact original inline `style` attribute. */
export function restorePeek(restore: PeekRestore | null | undefined): void {
  if (!restore) return;
  const { el, hadAttr, prevStyleAttr } = restore;
  el.removeAttribute(BLINK_PEEK_ATTR);
  if (hadAttr && prevStyleAttr !== null) {
    el.setAttribute('style', prevStyleAttr);
  } else {
    // Flush Blink's dirty inline-style cache before removing the attribute so Chromium leaves no empty style=""
    el.style.cssText = '';
    void el.getAttribute('style');
    el.removeAttribute('style');
  }
}
