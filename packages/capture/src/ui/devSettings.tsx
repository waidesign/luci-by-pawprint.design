import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Icon, IconCopy, IconReset, IconSuccess, PALETTE, RepoButton, Select } from '@luci-dev/ui';
import { DETAIL_LEVELS, REVIEWER_ROLES, type DetailLevel, type ReviewerRole } from '@luci-dev/format/feedback';
import { BLINK_TEXT, formatGateClaim, type CaptureSettings, type OnSpecConfig, type StyleSetting } from '@luci-dev/format/capture';
import { AppearanceControls, type UiPrefs } from './theme.js';
import { ButtonSpinner } from './loading.js';
import { TOOLS } from './tools.js';
import { projectLabel } from './projectLabel.js';

export const FEEDBACK_SETTINGS_KEY = 'luci.feedback.settings';
export const CAPTURE_SETTINGS_KEY = 'luci.capture.settings';
export const BLINK_SETTINGS_KEY = 'luci.blink.settings';
export const BLINK_SETTINGS_EVENT = 'luci-blink.settings';

export interface BlinkClientSettings {
  sideEffectCheck: boolean;
}

export const DEFAULT_BLINK_SETTINGS: BlinkClientSettings = {
  sideEffectCheck: true
};

export const CAPTURE_KEYS = { component: 'V', text: 'T', color: 'C', spacing: 'S', page: 'P', check: 'K', basket: 'B', menu: 'M' } as const;

export const MARKER_COLORS = [
  PALETTE['muzzle-900'],
  PALETTE['ginger-500'],
  PALETTE['collar-lime-500'],
  PALETTE['nose-pink-500'],
  PALETTE['info-700']
] as const;

export const MARKER_COLOR_NAMES: Record<string, string> = {
  [PALETTE['muzzle-900']]: 'Charcoal marker',
  [PALETTE['ginger-500']]: 'Ginger marker',
  [PALETTE['collar-lime-500']]: 'Lime marker',
  [PALETTE['nose-pink-500']]: 'Pink marker',
  [PALETTE['info-700']]: 'Teal marker'
};

export interface FeedbackSettings {
  markerColor: string;
  detail: DetailLevel;
  /** Highlight watched elements briefly after code edits and offer Before/After peek (default: true). */
  afterEditBlink?: boolean;
  /** Where "Send to webhook" posts the prompt; nothing is sent until the person presses it. */
  webhookUrl?: string;
}

export const DEFAULT_FEEDBACK_SETTINGS: FeedbackSettings = {
  markerColor: MARKER_COLORS[0],
  detail: 'standard',
  afterEditBlink: true
};

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function readSettings<T>(store: StorageLike | undefined, key: string, fallback: T): T {
  try {
    const raw = store ? store.getItem(key) : (typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch {
    return fallback;
  }
}

function writeSettings<T>(store: StorageLike | undefined, key: string, val: T): void {
  try {
    const str = JSON.stringify(val);
    if (store) store.setItem(key, str);
    else if (typeof localStorage !== 'undefined') localStorage.setItem(key, str);
  } catch {
    // ignore in sandboxed or storage-restricted frames
  }
}

export function readBlinkSettings(store?: StorageLike): BlinkClientSettings {
  const raw = readSettings<Partial<BlinkClientSettings>>(store, BLINK_SETTINGS_KEY, DEFAULT_BLINK_SETTINGS);
  return {
    sideEffectCheck: raw.sideEffectCheck !== false
  };
}

export function writeBlinkSettings(next: BlinkClientSettings, store?: StorageLike): void {
  const normalized: BlinkClientSettings = { sideEffectCheck: next.sideEffectCheck !== false };
  writeSettings(store, BLINK_SETTINGS_KEY, normalized);
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(BLINK_SETTINGS_EVENT, { detail: normalized }));
    }
  } catch {
    // ignore custom event dispatch errors
  }
}

export type DevToolTab = 'feedback' | 'layout' | 'capture';

export interface OnSpecSettingsView extends Required<OnSpecConfig> {
  hooks?: string[];
  hookFiles?: string[];
  hookErrors?: string[];
}

export interface OnSpecSettingsBridge {
  getSettings: () => Promise<OnSpecSettingsView>;
  setSettings: (patch: Partial<OnSpecConfig>) => Promise<OnSpecSettingsView>;
  getProfile: () => Promise<{ role: ReviewerRole; saved: boolean }>;
  setRole: (role: ReviewerRole) => Promise<{ role: ReviewerRole; saved: boolean }>;
}

export interface UpdateStatusView {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  dismissed: boolean;
  checkedAt: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
  preferences: { check: boolean; auto: boolean; dismissedVersion: string | null };
  install: { kind: 'npm' | 'pnpm' | 'local-dev'; canSelfUpdate: boolean; command: string };
  offlineOrSkipped?: boolean;
}

export interface UpgradeApplyView {
  ok: boolean;
  command: string;
  updatedTo?: string | null;
  message: string;
  error?: string;
}

export interface UpdatesBridge {
  getStatus: () => Promise<UpdateStatusView>;
  checkNow: () => Promise<UpdateStatusView>;
  setSettings: (patch: Partial<{ check: boolean; auto: boolean; dismissedVersion: string | null }>) => Promise<UpdateStatusView>;
  applyUpdate: () => Promise<UpgradeApplyView>;
}

/**
 * Reusable Updates section for both Dev Settings (Feedback/Layout/Capture) and the Chrome Extension Settings panel.
 */
export function UpdatesSettingsSection(props: {
  updates?: UpdatesBridge;
  extensionVersion?: string;
}) {
  const [status, setStatus] = useState<UpdateStatusView | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkedJustNow, setCheckedJustNow] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<UpgradeApplyView | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    if (!props.updates) return;
    void props.updates.getStatus().then(setStatus, () => undefined);
  }, [props.updates]);

  if (!props.updates && !props.extensionVersion) return null;

  const runCheck = async () => {
    if (!props.updates || checking) return;
    setChecking(true);
    setCheckedJustNow(false);
    setApplyResult(null);
    try {
      const [next] = await Promise.all([
        props.updates.checkNow(),
        new Promise<void>(r => setTimeout(r, 250))
      ]);
      setStatus(next);
      setCheckedJustNow(true);
      setTimeout(() => setCheckedJustNow(false), 1800);
    } catch {
      // ignore offline
    } finally {
      setChecking(false);
    }
  };

  const runApply = async () => {
    if (!props.updates || applying) return;
    setApplying(true);
    setApplyResult(null);
    try {
      const res = await props.updates.applyUpdate();
      setApplyResult(res);
      if (res.ok) {
        const next = await props.updates.getStatus().catch(() => null);
        if (next) setStatus(next);
      }
    } catch (err) {
      setApplyResult({
        ok: false,
        command: status?.install.command ?? 'npm install -g @luci-dev/cli@latest',
        message: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setApplying(false);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch { /* ignore */ }
  };

  const prefs = status?.preferences ?? { check: true, auto: false, dismissedVersion: null };
  const versionLabel = status?.currentVersion
    ? `CLI v${status.currentVersion}`
    : props.extensionVersion
      ? `Extension v${props.extensionVersion}`
      : 'Luci';

  return (
    <div class="stack settings-section" data-part="updates-settings">
      <div class="upd-head">
        <span class="field-label settings-title">Updates</span>
        <span class="dim" data-part="updates-version">
          {versionLabel}
          {props.extensionVersion && status?.currentVersion ? ` · Ext v${props.extensionVersion}` : ''}
        </span>
      </div>

      {props.updates && (
        <>
          <div class="upd-card" data-part="updates-status">
            <div class="upd-card-top">
              <span class="upd-status-text">
                {status?.updateAvailable && status.latestVersion
                  ? `Update available: Luci v${status.latestVersion} (you have v${status.currentVersion})`
                  : status?.latestVersion
                    ? (status.currentVersion && status.latestVersion !== status.currentVersion
                      ? `No updates available · On v${status.currentVersion} (latest: v${status.latestVersion})`
                      : `No updates available · Up to date (v${status.currentVersion || status.latestVersion})`)
                    : status?.offlineOrSkipped
                      ? 'Update check paused or offline'
                      : 'Check for a newer Luci CLI release'}
              </span>
              <button
                type="button"
                class="btn-secondary btn-sm btn-with-ico"
                data-action="check-updates"
                disabled={checking}
                onClick={() => void runCheck()}
              >
                {checking
                  ? <><ButtonSpinner />Checking…</>
                  : checkedJustNow
                    ? <><Icon icon={IconSuccess} size="compact" />Checked</>
                    : <><Icon icon={IconReset} size="compact" />Check now</>}
              </button>
            </div>

            {status?.updateAvailable && status.latestVersion && (
              <div class="stack" style={{ gap: '8px' }}>
                <div class="row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                  {status.install.canSelfUpdate ? (
                    <button
                      type="button"
                      class="btn-primary btn-sm"
                      data-action="apply-update"
                      disabled={applying}
                      onClick={() => void runApply()}
                    >
                      {applying ? <><ButtonSpinner />Updating…</> : `Update to v${status.latestVersion}`}
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="btn-secondary btn-sm btn-with-ico"
                      data-action="copy-update-cmd"
                      onClick={() => void copyCommand(status.install.command)}
                    >
                      <Icon icon={copiedCmd ? IconSuccess : IconCopy} size="compact" />
                      <span>{copiedCmd ? 'Copied command' : 'Copy update command'}</span>
                    </button>
                  )}
                  {(status.releaseNotes || status.releaseUrl) && (
                    <button
                      type="button"
                      class="btn-ghost btn-sm"
                      data-action="toggle-release-notes"
                      aria-expanded={notesOpen}
                      onClick={() => setNotesOpen(v => !v)}
                    >
                      {notesOpen ? 'Hide notes' : "What's new"}
                    </button>
                  )}
                  {!status.dismissed && (
                    <button
                      type="button"
                      class="btn-ghost btn-sm"
                      data-action="dismiss-update"
                      onClick={() => {
                        void props.updates!.setSettings({ dismissedVersion: status.latestVersion }).then(setStatus, () => undefined);
                      }}
                    >
                      Skip
                    </button>
                  )}
                </div>

                {notesOpen && (
                  <div class="upd-notes" data-part="release-notes">
                    {status.releaseNotes && <pre class="upd-notes-body">{status.releaseNotes}</pre>}
                    <a class="btn-link" href={status.releaseUrl} target="_blank" rel="noopener noreferrer">
                      Read full release notes
                    </a>
                  </div>
                )}
              </div>
            )}

            {applyResult && (
              <div class="stack" data-part="update-apply-result" style={{ gap: '4px' }}>
                <span class={applyResult.ok ? 'dim' : 'error'}>{applyResult.message}</span>
                {!applyResult.ok && (
                  <button
                    type="button"
                    class="btn-secondary btn-sm btn-with-ico"
                    data-action="copy-update-cmd"
                    onClick={() => void copyCommand(applyResult.command)}
                  >
                    <Icon icon={copiedCmd ? IconSuccess : IconCopy} size="compact" />
                    <span>{copiedCmd ? 'Copied' : applyResult.command}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div class="setting-row" data-part="updates-check-toggle">
            <div class="setting-copy">
              <span class="field-label">Check for updates</span>
              <span class="dim">Checks npm and GitHub Releases once a day. Zero telemetry.</span>
            </div>
            <div class="seg" role="group" aria-label="Check for updates">
              <button
                type="button"
                data-action="updates-check-on"
                aria-pressed={prefs.check}
                onClick={() => {
                  setStatus(prev => (prev ? { ...prev, preferences: { ...prev.preferences, check: true } } : prev));
                  void props.updates!.setSettings({ check: true }).then(setStatus, () => undefined);
                }}
              >
                On
              </button>
              <button
                type="button"
                data-action="updates-check-off"
                aria-pressed={!prefs.check}
                onClick={() => {
                  setStatus(prev => (prev ? { ...prev, preferences: { ...prev.preferences, check: false } } : prev));
                  void props.updates!.setSettings({ check: false }).then(setStatus, () => undefined);
                }}
              >
                Off
              </button>
            </div>
          </div>

          <div class="setting-row" data-part="updates-auto-toggle">
            <div class="setting-copy">
              <span class="field-label">Auto-update CLI</span>
              <span class="dim">Off by default. When On, `luci serve` and `luci init` update the global CLI automatically.</span>
            </div>
            <div class="seg" role="group" aria-label="Auto-update CLI">
              <button
                type="button"
                data-action="updates-auto-on"
                aria-pressed={prefs.auto}
                onClick={() => {
                  setStatus(prev => (prev ? { ...prev, preferences: { ...prev.preferences, auto: true } } : prev));
                  void props.updates!.setSettings({ auto: true }).then(setStatus, () => undefined);
                }}
              >
                On
              </button>
              <button
                type="button"
                data-action="updates-auto-off"
                aria-pressed={!prefs.auto}
                onClick={() => {
                  setStatus(prev => (prev ? { ...prev, preferences: { ...prev.preferences, auto: false } } : prev));
                  void props.updates!.setSettings({ auto: false }).then(setStatus, () => undefined);
                }}
              >
                Off
              </button>
            </div>
          </div>
        </>
      )}

      {props.extensionVersion && (
        <span class="dim">Chrome updates the extension automatically from the Chrome Web Store.</span>
      )}
    </div>
  );
}

export interface DevSettingsPanelProps {
  /** The currently active tool/mode in dev toolbar: 'feedback' | 'layout' | 'capture'. */
  currentMode: DevToolTab;
  /** UI preferences (theme, dock, placement). */
  uiPrefs: UiPrefs;
  onUiPrefsChange: (patch: Partial<UiPrefs>) => void;
  /** Project info from luci serve. */
  projectInfo?: {
    get: () => Promise<{ project?: string; name?: string; url?: string; initialized?: boolean } | null>;
    setUrl?: (url: string) => Promise<void>;
  };
  /** Storage for dev settings (defaults to localStorage if available). */
  store?: StorageLike;
  /** Feedback settings and updater (if passed directly). */
  feedbackSettings?: FeedbackSettings;
  onFeedbackSettingsChange?: (s: FeedbackSettings) => void;
  /** Capture settings and updater (if passed directly). */
  captureSettings?: CaptureSettings;
  onCaptureSettingsChange?: (s: CaptureSettings) => void;
  /** Whether Chrome lets Luci use the debugger (the extension; a required permission there), and a way to open help about it. */
  debuggerPermission?: {
    get: () => Promise<boolean>;
    request?: () => void;
  };
  /** Opens Luci's help page, at a section when given ("About the debugger" uses it). */
  onHelp?: (section?: string) => void;
  /** If in feedback mode and there are notes, allow clearing all. */
  feedbackNotesCount?: number;
  onClearAllFeedbackNotes?: () => void;
  /** On spec settings & local user role (v0.7, connected project only). */
  onSpecSettings?: OnSpecSettingsBridge;
  /** Blink 0.9 side-effect check state and edit-tracking hint. */
  blinkSettings?: {
    editTrackingActive?: boolean;
    getEditTrackingActive?: () => boolean | undefined;
    subscribe?: (listener: (editTrackingActive: boolean | undefined) => void) => () => void;
    supported?: boolean;
    getSupported?: () => boolean | undefined;
    subscribeSupported?: (listener: (supported: boolean | undefined) => void) => () => void;
    onChange?: (next: BlinkClientSettings) => void;
  };
  /** Luci CLI update check, release notes, and opt-in auto-update bridge. */
  updates?: UpdatesBridge;
}

/**
 * Unified DevTool settings modal with 3 tool tabs: [ Feedback ] | [ Layout ] | [ Capture ].
 * Shared settings (Connected project card, Appearance theme & position) stay outside the tool tabs.
 */
export function DevSettingsPanel(props: DevSettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<DevToolTab>(props.currentMode);

  // Feedback settings
  const [fbSettings, setFbSettings] = useState<FeedbackSettings>(() =>
    props.feedbackSettings ?? readSettings<FeedbackSettings>(props.store, FEEDBACK_SETTINGS_KEY, DEFAULT_FEEDBACK_SETTINGS)
  );
  const [hook, setHook] = useState(fbSettings.webhookUrl ?? '');
  const [confirmClear, setConfirmClear] = useState(false);
  const validHook = !hook || /^https?:\/\/\S+$/.test(hook);

  const updateFbSettings = (next: FeedbackSettings) => {
    setFbSettings(next);
    writeSettings(props.store, FEEDBACK_SETTINGS_KEY, next);
    props.onFeedbackSettingsChange?.(next);
  };

  // Capture settings
  const [capSettings, setCapSettings] = useState<CaptureSettings>(() =>
    props.captureSettings ?? readSettings<CaptureSettings>(props.store, CAPTURE_SETTINGS_KEY, {})
  );

  const updateCapSettings = (next: CaptureSettings) => {
    setCapSettings(next);
    writeSettings(props.store, CAPTURE_SETTINGS_KEY, next);
    props.onCaptureSettingsChange?.(next);
  };

  // Project info
  const [activeProject, setActiveProject] = useState<{ project?: string; name?: string; url?: string; initialized?: boolean } | null>(null);
  const [bridgePortInput, setBridgePortInput] = useState('');
  // Until the first answer, the card says it is checking (not "Not connected", which may be wrong)
  const [projectChecked, setProjectChecked] = useState(!props.projectInfo?.get);

  const refreshProject = () => {
    if (props.projectInfo?.get) {
      void props.projectInfo.get().then(p => {
        setActiveProject(p);
        if (p?.url) setBridgePortInput(p.url);
      }, () => setActiveProject(null)).finally(() => setProjectChecked(true));
    }
  };

  useEffect(() => {
    refreshProject();
  }, []);

  // Debugger info
  const [debuggerGranted, setDebuggerGranted] = useState(false);
  useEffect(() => {
    if (props.debuggerPermission?.get) {
      void props.debuggerPermission.get().then(setDebuggerGranted, () => setDebuggerGranted(false));
    }
  }, []);

  // On spec settings & local user role (v0.7)
  const [specCfg, setSpecCfg] = useState<OnSpecSettingsView>({ blockDone: true, hoverBadge: false });
  const [confirmGateOn, setConfirmGateOn] = useState(false);
  const [gateHookErrors, setGateHookErrors] = useState<string[]>([]);
  const [userRole, setUserRole] = useState<ReviewerRole>('Designer');
  const [blinkCfg, setBlinkCfg] = useState<BlinkClientSettings>(() => readBlinkSettings(props.store));
  const [blinkEditTracking, setBlinkEditTracking] = useState<boolean | undefined>(
    () => props.blinkSettings?.getEditTrackingActive?.() ?? props.blinkSettings?.editTrackingActive
  );
  const [blinkSupported, setBlinkSupported] = useState<boolean | undefined>(
    () => props.blinkSettings?.getSupported?.() ?? props.blinkSettings?.supported
  );
  const updateBlinkCfg = (next: BlinkClientSettings) => {
    const normalized: BlinkClientSettings = { sideEffectCheck: next.sideEffectCheck !== false };
    setBlinkCfg(normalized);
    writeBlinkSettings(normalized, props.store);
    props.blinkSettings?.onChange?.(normalized);
  };
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onBlinkChange = () => setBlinkCfg(readBlinkSettings(props.store));
    window.addEventListener(BLINK_SETTINGS_EVENT, onBlinkChange);
    return () => window.removeEventListener(BLINK_SETTINGS_EVENT, onBlinkChange);
  }, [props.store]);
  useEffect(() => {
    if (!props.blinkSettings) {
      setBlinkEditTracking(undefined);
      setBlinkSupported(undefined);
      return;
    }
    setBlinkEditTracking(props.blinkSettings.getEditTrackingActive?.() ?? props.blinkSettings.editTrackingActive);
    setBlinkSupported(props.blinkSettings.getSupported?.() ?? props.blinkSettings.supported);
    const unsubEdit = props.blinkSettings.subscribe?.(setBlinkEditTracking);
    const unsubSupported = props.blinkSettings.subscribeSupported?.(setBlinkSupported);
    return () => {
      unsubEdit?.();
      unsubSupported?.();
    };
  }, [props.blinkSettings]);
  useEffect(() => {
    if (!props.onSpecSettings) return;
    void props.onSpecSettings.getSettings().then(setSpecCfg, () => undefined);
    void props.onSpecSettings.getProfile().then(p => setUserRole(p.role), () => undefined);
  }, [props.onSpecSettings]);
  const useDebugger = capSettings.useDebugger ?? true;
  /** "About the debugger": the help page at its debugger section, whatever the debugger's state. */
  const openDebuggerHelp = () => {
    if (props.onHelp) props.onHelp('debugger-permission');
    else props.debuggerPermission?.request?.();
  };

  return (
    <div class="panel dev-settings" role="dialog" aria-label="Settings" data-part="settings">
      <div class="settings-head">
        <div class="row" style={{ alignItems: 'center', gap: '8px' }}>
          <h2>Settings</h2>
        </div>
        <RepoButton />
      </div>

      {/* Shared settings (outside tool tabs): Connected Project */}
      <div class="project-card" data-part="connected-project">
        <div class="project-header">
          <span class={`status-dot ${!activeProject?.project ? 'offline' : (activeProject.initialized === false ? 'warning' : 'online')}`} aria-hidden="true"></span>
          <div class="project-info">
            {!projectChecked ? (
              <span class="project-name" data-part="project-checking">Checking the connection…</span>
            ) : activeProject?.project ? (
              activeProject.initialized === false ? (
                <>
                  <span class="project-name">Connected, but this folder isn't set up for Luci. Run <code>luci init</code> in your project folder.</span>
                  <span class="project-path dim">{projectLabel(activeProject)}</span>
                </>
              ) : (
                <>
                  <span class="project-name">{activeProject.name ? `Connected to ${activeProject.name}` : 'Not connected to a project'}</span>
                  <span class="project-path dim">{projectLabel(activeProject)}</span>
                </>
              )
            ) : (
              <>
                <span class="project-name">Not connected to a project</span>
                <span class="project-hint dim">Run <code>luci serve</code> in your project terminal</span>
              </>
            )}
          </div>
        </div>
        {props.projectInfo?.setUrl && (
          <div class="project-port-row">
            <label class="dim" for="luci-bridge-url">Bridge:</label>
            <input
              id="luci-bridge-url"
              type="text"
              class="port-input"
              data-part="port-input"
              value={bridgePortInput}
              placeholder="http://127.0.0.1:4545"
              onChange={(e: Event) => {
                const val = (e.currentTarget as HTMLInputElement).value;
                setBridgePortInput(val);
                void props.projectInfo?.setUrl?.(val).then(refreshProject);
              }}
            />
          </div>
        )}
      </div>

      {/* Shared settings (outside tool tabs): Appearance */}
      <AppearanceControls
        prefs={props.uiPrefs}
        onChange={props.onUiPrefsChange}
        movable
        moved={Boolean(props.uiPrefs.devPlace)}
      />

      {props.onSpecSettings && (
        <>
          <hr class="settings-divider section-divider" />
          <div class="stack settings-section" data-part="on-spec-settings">
            <span class="field-label settings-title">On spec</span>
            <label class="field-stack">
              <span class="dim">Your role</span>
              <Select
                data-part="user-role-select"
                value={userRole}
                onChange={(e: Event) => {
                  const nextRole = (e.currentTarget as HTMLSelectElement).value as ReviewerRole;
                  setUserRole(nextRole);
                  void props.onSpecSettings?.setRole(nextRole).then(p => setUserRole(p.role), () => undefined);
                }}
              >
                {REVIEWER_ROLES.map(r => <option key={r} value={r}>{r}</option>)}
              </Select>
              <span class="dim">Saved locally in <code>~/.luci/profile.json</code> (roles only, never personal names).</span>
            </label>
            <div class="stack" data-part="on-spec-block-done">
              <div class="setting-row">
                <div class="setting-copy">
                  <span class="field-label">Stop agent when components drift</span>
                </div>
                <div class="seg" role="group" aria-label="Stop agent when components drift">
                  <button
                    type="button"
                    data-action="on-spec-gate-on"
                    aria-pressed={specCfg.blockDone}
                    onClick={() => {
                      if (!specCfg.blockDone) {
                        if ((specCfg.hookFiles?.length ?? 0) === 0 && (specCfg.hooks?.length ?? 0) > 0) {
                          setGateHookErrors([]);
                          setSpecCfg(prev => ({ ...prev, blockDone: true }));
                          void props.onSpecSettings?.setSettings({ blockDone: true }).then(next => {
                            setSpecCfg(next);
                            setGateHookErrors(next.hookErrors ?? []);
                          }, () => {
                            setSpecCfg(prev => ({ ...prev, blockDone: false }));
                          });
                        } else {
                          setConfirmGateOn(true);
                          setGateHookErrors([]);
                        }
                      }
                    }}
                  >
                    On
                  </button>
                  <button
                    type="button"
                    data-action="on-spec-gate-off"
                    aria-pressed={!specCfg.blockDone}
                    onClick={() => {
                      setConfirmGateOn(false);
                      setGateHookErrors([]);
                      setSpecCfg(prev => ({ ...prev, blockDone: false }));
                      void props.onSpecSettings?.setSettings({ blockDone: false }).then(setSpecCfg, () => undefined);
                    }}
                  >
                    Off
                  </button>
                </div>
              </div>
              {(() => {
                const visibleErrors = gateHookErrors.length > 0 ? gateHookErrors : (specCfg.hookErrors ?? []);
                return (
                  <>
                    {confirmGateOn && (
                      <div class="confirm-card" data-part="on-spec-gate-confirm-box">
                        {(specCfg.hookFiles && specCfg.hookFiles.length > 0) ? (
                          <>
                            <p class="dim" style={{ margin: 0 }}>
                              This changes: {specCfg.hookFiles.join(', ')}.
                            </p>
                            <div class="row">
                              <button
                                type="button"
                                class="btn-primary btn-sm"
                                data-action="on-spec-gate-confirm"
                                onClick={() => {
                                  setConfirmGateOn(false);
                                  setSpecCfg(prev => ({ ...prev, blockDone: true }));
                                  void props.onSpecSettings?.setSettings({ blockDone: true }).then(next => {
                                    setSpecCfg(next);
                                    setGateHookErrors(next.hookErrors ?? []);
                                  }, () => {
                                    setSpecCfg(prev => ({ ...prev, blockDone: false }));
                                  });
                                }}
                              >
                                Turn on
                              </button>
                              <button
                                type="button"
                                class="btn-ghost btn-sm"
                                data-action="on-spec-gate-cancel"
                                onClick={() => setConfirmGateOn(false)}
                              >
                                Cancel
                              </button>
                            </div>
                          </>
                        ) : (
                          <>
                            {visibleErrors.length > 0 ? (
                              visibleErrors.map(err => (
                                <p class="error" data-part="on-spec-gate-error" style={{ margin: 0 }}>{err}</p>
                              ))
                            ) : (
                              <p class="dim" style={{ margin: 0 }}>
                                Luci couldn't list the files it would change.
                              </p>
                            )}
                            <div class="row">
                              <button
                                type="button"
                                class="btn-ghost btn-sm"
                                data-action="on-spec-gate-cancel"
                                onClick={() => setConfirmGateOn(false)}
                              >
                                Cancel
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    {(!confirmGateOn || (specCfg.hookFiles?.length ?? 0) > 0) && visibleErrors.map(err => (
                      <p class="error" data-part="on-spec-gate-error" style={{ margin: 0 }}>{err}</p>
                    ))}
                  </>
                );
              })()}
              {(() => {
                const claim = formatGateClaim(specCfg.hooks ?? []);
                return claim ? <span class="dim" data-part="on-spec-gate-claim">{claim}</span> : null;
              })()}
            </div>
            <div class="setting-row" data-part="on-spec-hover-badge-toggle">
              <div class="setting-copy">
                <span class="field-label">Show On spec badge on hover</span>
                <span class="dim">Off by default. Shows a small calm chip when hovering checked components.</span>
              </div>
              <div class="seg" role="group" aria-label="Show On spec badge on hover">
                <button
                  type="button"
                  data-action="on-spec-hover-on"
                  aria-pressed={specCfg.hoverBadge}
                  onClick={() => {
                    setSpecCfg(prev => ({ ...prev, hoverBadge: true }));
                    void props.onSpecSettings?.setSettings({ hoverBadge: true }).then(setSpecCfg, () => undefined);
                  }}
                >
                  On
                </button>
                <button
                  type="button"
                  data-action="on-spec-hover-off"
                  aria-pressed={!specCfg.hoverBadge}
                  onClick={() => {
                    setSpecCfg(prev => ({ ...prev, hoverBadge: false }));
                    void props.onSpecSettings?.setSettings({ hoverBadge: false }).then(setSpecCfg, () => undefined);
                  }}
                >
                  Off
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {props.blinkSettings && (
        <>
          <hr class="settings-divider section-divider" />
          {/* Its own section with no section title (Lucas, 11 Dec); the notes sit under the row */}
          <div class="settings-section" data-part="side-effect-check-setting">
            <div class="stack">
              <div class="setting-row">
                <div class="setting-copy">
                  <span class="field-label">Side effect check</span>
                  <span class="dim">Watches for changes outside the files your agent edited.</span>
                </div>
                <div class="seg" role="group" aria-label="Side effect check">
                  <button
                    type="button"
                    data-action="side-effect-check-on"
                    aria-pressed={blinkCfg.sideEffectCheck}
                    onClick={() => updateBlinkCfg({ sideEffectCheck: true })}
                  >
                    On
                  </button>
                  <button
                    type="button"
                    data-action="side-effect-check-off"
                    aria-pressed={!blinkCfg.sideEffectCheck}
                    onClick={() => updateBlinkCfg({ sideEffectCheck: false })}
                  >
                    Off
                  </button>
                </div>
              </div>
              {blinkSupported === false && (
                <span class="dim" data-part="side-effect-unsupported-note">{BLINK_TEXT.unsupportedDevServer}</span>
              )}
              {blinkEditTracking === false && (
                <span class="dim" data-part="side-effect-edit-tracking-note">{BLINK_TEXT.hooksMissingHint}</span>
              )}
            </div>
          </div>
        </>
      )}

      {props.updates && (
        <>
          <hr class="settings-divider section-divider" />
          <UpdatesSettingsSection updates={props.updates} />
        </>
      )}

      <hr class="settings-divider section-divider" />

      {/* Tool tabs bar */}
      <div class="setting-tools-header settings-section">
        <span class="field-label settings-title">Tool preferences</span>
        <div class="seg tool-tabs" role="tablist" aria-label="Tool preferences">
          <button
            type="button"
            role="tab"
            class="tab-btn"
            data-tool-tab="feedback"
            aria-selected={activeTab === 'feedback'}
            onClick={() => setActiveTab('feedback')}
          >
            Feedback
          </button>
          <button
            type="button"
            role="tab"
            class="tab-btn"
            data-tool-tab="layout"
            aria-selected={activeTab === 'layout'}
            onClick={() => setActiveTab('layout')}
          >
            Layout
          </button>
          <button
            type="button"
            role="tab"
            class="tab-btn"
            data-tool-tab="capture"
            aria-selected={activeTab === 'capture'}
            onClick={() => setActiveTab('capture')}
          >
            Capture
          </button>
        </div>
      </div>

      {/* Tool tab panels */}
      {activeTab === 'feedback' && (
        <div class="tool-settings-body" data-part="feedback-settings-tab">
          <div class="stack">
            <span class="field-label">Marker color</span>
            <div class="swatches" role="group" aria-label="Marker color">
              {MARKER_COLORS.map(c => (
                <button
                  type="button"
                  aria-label={MARKER_COLOR_NAMES[c] ?? `${c} marker`}
                  aria-pressed={fbSettings.markerColor === c}
                  data-color={c}
                  style={{ background: c }}
                  onClick={() => updateFbSettings({ ...fbSettings, markerColor: c })}
                />
              ))}
            </div>
          </div>
          <label class="field-stack">
            <span class="field-label">Prompt detail</span>
            <Select
              data-part="detail"
              value={fbSettings.detail}
              onChange={(e: Event) => updateFbSettings({ ...fbSettings, detail: (e.currentTarget as HTMLSelectElement).value as DetailLevel })}
            >
              {DETAIL_LEVELS.map(d => <option value={d}>{d}</option>)}
            </Select>
            <span class="dim">compact: selector and text. standard: + source file and components. detailed: + computed styles.</span>
          </label>
          <div class="setting-row" data-part="after-edit-blink">
            <div class="setting-copy">
              <span class="field-label">After-Edit Blink</span>
              <span class="dim">Briefly highlights noted elements when code updates, with a Before/After peek toggle.</span>
            </div>
            <div class="seg" role="group" aria-label="After-Edit Blink">
              <button
                type="button"
                data-action="after-edit-blink-on"
                aria-pressed={fbSettings.afterEditBlink !== false}
                onClick={() => updateFbSettings({ ...fbSettings, afterEditBlink: true })}
              >
                On
              </button>
              <button
                type="button"
                data-action="after-edit-blink-off"
                aria-pressed={fbSettings.afterEditBlink === false}
                onClick={() => updateFbSettings({ ...fbSettings, afterEditBlink: false })}
              >
                Off
              </button>
            </div>
          </div>
          <div class="stack">
            <span class="field-label">Webhook (optional)</span>
            <input
              type="url"
              class="field"
              data-part="webhook"
              placeholder="https://..."
              value={hook}
              onInput={(e: Event) => setHook((e.currentTarget as HTMLInputElement).value.trim())}
            />
            <div class="row">
              <button
                type="button"
                class="btn-secondary"
                data-action="save-webhook"
                disabled={!validHook}
                onClick={() => {
                  const { webhookUrl: _w, ...rest } = fbSettings;
                  updateFbSettings(hook ? { ...rest, webhookUrl: hook } : rest);
                }}
              >
                Save webhook
              </button>
              <span class="dim">Sent only when you press Send to webhook.</span>
            </div>
          </div>
          {props.onClearAllFeedbackNotes && (
            confirmClear ? (
              <div class="confirm-card" data-part="clear-all-confirm-box">
                <p class="dim" style={{ margin: 0 }}>Delete every note on every page?</p>
                <div class="row">
                  <button
                    class="btn-danger btn-sm"
                    type="button"
                    data-action="clear-all"
                    onClick={() => {
                      props.onClearAllFeedbackNotes?.();
                      setConfirmClear(false);
                    }}
                  >
                    Delete
                  </button>
                  <button type="button" class="btn-ghost btn-sm" onClick={() => setConfirmClear(false)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div class="row danger">
                <button
                  class="btn-danger-text btn-sm"
                  type="button"
                  data-action="clear-all"
                  disabled={!props.feedbackNotesCount}
                  onClick={() => setConfirmClear(true)}
                >
                  Clear all notes
                </button>
              </div>
            )
          )}
        </div>
      )}

      {activeTab === 'layout' && (
        <div class="tool-settings-body" data-part="layout-settings-tab">
          <div class="stack">
            <span class="field-label">Spacing & layout guidance</span>
            <p class="tip-box">
              Values snap to the page's detected spacing scale (e.g. 4px / 8px). Elements can be moved, resized and spaced freely.
            </p>
            <p class="dim">
              Preview changes live in the browser without modifying code. When finished, Copy prompt generates a structured layout plan for your agent.
            </p>
          </div>
        </div>
      )}

      {activeTab === 'capture' && (
        <div class="tool-settings-body" data-part="capture-settings-tab">
          <div class="stack">
            <span class="field-label">Default file format</span>
            <div class="settings-grid">
              <label class="field-stack" title="Smart uses rem for text and spacing, preserves authored %/vw/vh for layouts, and keeps borders and radii in px">
                <span class="dim">Units</span>
                <Select
                  data-setting="units"
                  value={capSettings.units ?? 'smart'}
                  onChange={(e: Event) => updateCapSettings({ ...capSettings, units: (e.currentTarget as HTMLSelectElement).value as 'smart' })}
                >
                  <option value="smart">Smart (rem / % / px)</option><option value="px">px</option><option value="rem">rem</option><option value="both">both</option>
                </Select>
              </label>
              <label class="field-stack">
                <span class="dim">Colours</span>
                <Select
                  data-setting="colors"
                  value={capSettings.colors ?? 'hex'}
                  onChange={(e: Event) => updateCapSettings({ ...capSettings, colors: (e.currentTarget as HTMLSelectElement).value as 'hex' })}
                >
                  <option value="hex">hex</option><option value="rgb">rgb</option><option value="hsl">hsl</option><option value="oklch">oklch</option>
                </Select>
              </label>
              <label class="field-stack" title="The file's source line: the page address, or only the site name">
                <span class="dim">Source</span>
                <Select
                  data-setting="source"
                  value={capSettings.source ?? 'page'}
                  onChange={(e: Event) => updateCapSettings({ ...capSettings, source: (e.currentTarget as HTMLSelectElement).value as 'page' })}
                >
                  <option value="page">page address</option><option value="site">site name only</option>
                </Select>
              </label>
              <label class="field-stack" title="The file you copy, download and export: DESIGN.md for Google Stitch, Luci's tables, Tailwind CSS, or CSS Variables">
                <span class="dim">File</span>
                <Select
                  data-setting="style"
                  value={capSettings.style ?? 'stitch'}
                  onChange={(e: Event) => updateCapSettings({ ...capSettings, style: (e.currentTarget as HTMLSelectElement).value as StyleSetting })}
                >
                  <option value="stitch">DESIGN.md (Stitch)</option>
                  <option value="luci">Luci tables</option>
                  <option value="tailwind">Tailwind v4 (@theme)</option>
                  <option value="tailwind-v3">Tailwind v3 (config.js)</option>
                  <option value="css-vars">CSS Variables (tokens.css)</option>
                </Select>
              </label>
            </div>
          </div>
          {props.debuggerPermission && (
            <div class="project-card" data-part="debugger-permission">
              <div class="project-header">
                <span class={`status-dot ${debuggerGranted && useDebugger ? 'online' : 'offline'}`} aria-hidden="true"></span>
                <div class="project-info">
                  <span class="project-name">
                    {debuggerGranted
                      ? (useDebugger ? 'Debugger: on' : 'Debugger: off')
                      : 'Debugger: not available'}
                  </span>
                  <span class="project-hint dim">
                    {debuggerGranted
                      ? (useDebugger
                        ? 'Luci uses it during a capture for exact states and widths, then detaches it'
                        : 'Luci never attaches it: states come from stylesheet rules, widths from a hidden frame')
                      : 'Chrome is not letting Luci use it: states come from stylesheet rules, widths from a hidden frame'}
                  </span>
                </div>
              </div>
              <div class="project-port-row">
                {debuggerGranted && (
                  <button
                    type="button"
                    class="btn-secondary"
                    data-action="toggle-debugger"
                    onClick={() => updateCapSettings({ ...capSettings, useDebugger: !useDebugger })}
                  >
                    {useDebugger ? "Don't use the debugger" : 'Use the debugger'}
                  </button>
                )}
                <button type="button" class="btn-secondary" data-action="debugger-help" onClick={openDebuggerHelp}>
                  About the debugger
                </button>
              </div>
            </div>
          )}
          <div class="stack">
            <span class="field-label">Keys</span>
            <div class="shortcut-list" data-part="keys">
              <span>{TOOLS.map(t => <><kbd class="kbd">{CAPTURE_KEYS[t]}</kbd> </>) }</span>
              <span class="dim">Component, Text, Colour, Spacing</span>
              <span><kbd class="kbd">{CAPTURE_KEYS.page}</kbd> <kbd class="kbd">{CAPTURE_KEYS.check}</kbd></span>
              <span class="dim">Whole page, Check a build</span>
              <span><kbd class="kbd">{CAPTURE_KEYS.basket}</kbd> <kbd class="kbd">{CAPTURE_KEYS.menu}</kbd></span>
              <span class="dim">Basket, this menu</span>
              <span><kbd class="kbd">↑</kbd> <kbd class="kbd">↓</kbd></span>
              <span class="dim">Wider or narrower selection</span>
              <span><kbd class="kbd">Enter</kbd></span>
              <span class="dim">Pick, then take This one</span>
              <span><kbd class="kbd">Esc</kbd></span>
              <span class="dim">Stop picking, or close the panel</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
