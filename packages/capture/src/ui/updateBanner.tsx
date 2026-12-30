/**
 * Calm, dismissible Update Available banner for the dev toolbar (mounted in its own shadow root).
 * Only visible when a newer Luci CLI release is available and has not been dismissed for that version.
 */
import { h, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Icon, IconClose, IconCopy, IconDownload, IconSuccess, UI_CSS, loadFonts } from '@luci-dev/ui';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import type { UpdateStatusView, UpdatesBridge, UpgradeApplyView } from './devSettings.js';
import { ButtonSpinner } from './loading.js';
import { ON_SPEC_CSS } from './styles.js';
import { readUiPrefs, UI_PREFS_EVENT } from './theme.js';

export const UPDATE_BANNER_TAG = 'luci-update-banner';

export interface UpdateBannerHandle {
  readonly host: HTMLElement;
  update(status: UpdateStatusView | null): void;
  destroy(): void;
}

interface BannerStore {
  get(): UpdateStatusView | null;
  set(next: UpdateStatusView | null): void;
  subscribe(fn: () => void): () => void;
}

function UpdateBannerView({ doc, store, bridge }: { doc: Document; store: BannerStore; bridge: UpdatesBridge }) {
  const [status, setStatus] = useState<UpdateStatusView | null>(() => store.get());
  const [theme, setTheme] = useState(() => readUiPrefs(doc).theme);
  const [notesOpen, setNotesOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<UpgradeApplyView | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    const sync = () => setStatus(store.get());
    // An update between the first render and now would be missed
    sync();
    return store.subscribe(sync);
  }, [store]);
  useEffect(() => {
    const sync = () => setTheme(readUiPrefs(doc).theme);
    doc.addEventListener(UI_PREFS_EVENT, sync);
    return () => doc.removeEventListener(UI_PREFS_EVENT, sync);
  }, [doc]);

  if (!status || !status.updateAvailable || status.dismissed || !status.latestVersion) return null;

  const dismiss = async () => {
    const ver = status.latestVersion!;
    store.set({ ...status, dismissed: true });
    try {
      const next = await bridge.setSettings({ dismissedVersion: ver });
      store.set(next);
    } catch { /* already hidden locally */ }
  };

  const apply = async () => {
    if (applying) return;
    setApplying(true);
    setApplyResult(null);
    try {
      const res = await bridge.applyUpdate();
      setApplyResult(res);
    } catch (err) {
      setApplyResult({
        ok: false,
        command: status.install.command,
        message: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setApplying(false);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await (doc.defaultView ?? window).navigator.clipboard?.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch { /* ignore */ }
  };

  return (
    <div class="luci-theme" data-theme={theme}>
      <div class="upd-banner" role="status" aria-live="polite" data-part="update-banner">
        <div class="upd-banner-top">
          <span class="upd-banner-title">
            <Icon icon={IconDownload} size="compact" />
            <span>Luci v{status.latestVersion} is available</span>
          </span>
          <button
            type="button"
            class="btn-ghost btn-sm btn-icon"
            data-action="dismiss-update-banner"
            aria-label={`Dismiss update notice for v${status.latestVersion}`}
            title="Skip this version"
            onClick={() => void dismiss()}
          >
            <Icon icon={IconClose} size="compact" />
          </button>
        </div>

        <p class="upd-banner-sub">You are on v{status.currentVersion}.</p>

        <div class="upd-banner-actions">
          {status.install.canSelfUpdate ? (
            <button
              type="button"
              class="btn-primary btn-sm"
              data-action="banner-apply-update"
              disabled={applying}
              onClick={() => void apply()}
            >
              {applying ? <><ButtonSpinner />Updating…</> : 'Update now'}
            </button>
          ) : (
            <button
              type="button"
              class="btn-secondary btn-sm btn-with-ico"
              data-action="banner-copy-cmd"
              onClick={() => void copyCommand(status.install.command)}
            >
              <Icon icon={copiedCmd ? IconSuccess : IconCopy} size="compact" />
              <span>{copiedCmd ? 'Copied command' : 'Copy update command'}</span>
            </button>
          )}
          <button
            type="button"
            class="btn-ghost btn-sm"
            data-action="banner-toggle-notes"
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen(v => !v)}
          >
            {notesOpen ? 'Hide notes' : "What's new"}
          </button>
        </div>

        {notesOpen && (
          <div class="upd-notes" data-part="banner-release-notes">
            {status.releaseNotes && <pre class="upd-notes-body">{status.releaseNotes}</pre>}
            <a class="btn-link" href={status.releaseUrl} target="_blank" rel="noopener noreferrer">
              Full release notes
            </a>
          </div>
        )}

        {applyResult && (
          <div class="upd-banner-result" data-part="banner-apply-result">
            <span>{applyResult.message}</span>
            {!applyResult.ok && (
              <button
                type="button"
                class="btn-secondary btn-sm btn-with-ico"
                onClick={() => void copyCommand(applyResult.command)}
              >
                <Icon icon={copiedCmd ? IconSuccess : IconCopy} size="compact" />
                <span>{copiedCmd ? 'Copied' : applyResult.command}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function mountUpdateBanner(options: { doc?: Document; bridge: UpdatesBridge; initial?: UpdateStatusView | null }): UpdateBannerHandle {
  const doc = options.doc ?? document;
  loadFonts(doc);
  doc.querySelectorAll(UPDATE_BANNER_TAG).forEach(el => el.remove());

  const host = doc.createElement(UPDATE_BANNER_TAG);
  host.setAttribute(LUCI_UI_ATTRIBUTE, '');
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = `${UI_CSS}\n${ON_SPEC_CSS}`;
  const mountEl = doc.createElement('div');
  root.append(style, mountEl);
  doc.documentElement.appendChild(host);

  let current: UpdateStatusView | null = options.initial ?? null;
  const listeners = new Set<() => void>();
  const store: BannerStore = {
    get: () => current,
    set(next) {
      current = next;
      for (const fn of listeners) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    }
  };

  render(<UpdateBannerView doc={doc} store={store} bridge={options.bridge} />, mountEl);

  return {
    host,
    update(status) { store.set(status); },
    destroy() {
      listeners.clear();
      render(null, mountEl);
      host.remove();
    }
  };
}
