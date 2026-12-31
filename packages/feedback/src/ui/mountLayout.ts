/** Put Layout mode on a page, in its own shadow root (the page's preview stylesheet is the only thing it adds outside). */
import { h, render } from 'preact';
import { LUCI_UI_ATTRIBUTE, type BlinkButtonProps, type DevSettingsPanelProps, type ModeSwitchProps, type OnSpecSettingsBridge, type StorageLike, type UpdatesBridge } from '@luci-dev/capture';
import { loadFonts } from '@luci-dev/ui';
import type { FeedbackBackend } from '../backend.js';
import { FEEDBACK_CSS } from './styles.js';
import { Layout } from './layout.js';

export const LAYOUT_TAG = 'luci-layout';

export interface LayoutMountOptions {
  backend: FeedbackBackend;
  doc?: Document;
  modes?: ModeSwitchProps;
  blink?: BlinkButtonProps;
  connectNote?: string;
  /** Check for the project again: its backend, or why not. `keep`, asked once it answered: keep Layout open with its plan. */
  onConnect?: (keep: () => boolean) => Promise<string | FeedbackBackend>;
  onClose?: () => void;
  /** Active project details (from luci serve /health). */
  projectInfo?: {
    get: () => Promise<{ project?: string; name?: string; url?: string } | null>;
    setUrl?: (url: string) => Promise<void>;
  };
  store?: StorageLike;
  onSpecSettings?: OnSpecSettingsBridge;
  blinkSettings?: DevSettingsPanelProps['blinkSettings'];
  updates?: UpdatesBridge;
}

export function mountLayout(options: LayoutMountOptions): { host: HTMLElement; destroy(): void } {
  const doc = options.doc ?? document;
  doc.querySelector(LAYOUT_TAG)?.remove();
  const host = doc.createElement(LAYOUT_TAG);
  host.setAttribute(LUCI_UI_ATTRIBUTE, '');
  doc.documentElement.appendChild(host);
  loadFonts(doc);
  const root = host.attachShadow({ mode: 'open' });
  for (const type of ['keydown', 'keyup', 'keypress'] as const) {
    root.addEventListener(type, (e) => {
      const t = e.composedPath()[0];
      if (t instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) e.stopPropagation();
    });
  }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'] as const) {
    root.addEventListener(type, (e) => e.stopPropagation());
  }
  const style = doc.createElement('style');
  style.textContent = FEEDBACK_CSS;
  root.appendChild(style);
  const mountPoint = doc.createElement('div');
  root.appendChild(mountPoint);
  // Unmounting runs Layout's cleanup, which takes the preview off the page
  const destroy = () => {
    render(null, mountPoint);
    host.remove();
  };
  render(h(Layout, {
    doc,
    backend: options.backend,
    ...(options.modes ? { modes: options.modes } : {}),
    ...(options.blink ? { blink: options.blink } : {}),
    ...(options.connectNote ? { connectNote: options.connectNote } : {}),
    ...(options.onConnect ? { onConnect: options.onConnect } : {}),
    ...(options.projectInfo ? { projectInfo: options.projectInfo } : {}),
    ...(options.store ? { store: options.store } : {}),
    ...(options.onSpecSettings ? { onSpecSettings: options.onSpecSettings } : {}),
    ...(options.blinkSettings ? { blinkSettings: options.blinkSettings } : {}),
    ...(options.updates ? { updates: options.updates } : {}),
    onClose: () => { destroy(); options.onClose?.(); }
  }), mountPoint);
  return { host, destroy };
}
