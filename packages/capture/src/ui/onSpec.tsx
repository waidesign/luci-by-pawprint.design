/**
 * On spec devtool UI (v0.7, Brief 01 req. 1-4, 14-20, 22-23, 25):
 * - Calm after-edit pill ("12/12 on spec" / "10/12 on spec · 2 need you") with Lucide paw-print
 *   that settles over 200ms ease-out when earned (off under prefers-reduced-motion).
 * - On spec list panel: icon + word everywhere, never colour alone, no red/alarms for drift.
 * - Human decisions: Excuse (reason required), Update rule (confirmation before saving),
 *   Send back (optional note), plus one-time local role prompt (~/.luci/profile.json).
 * - "Why this rule?" provenance & history view + challenge banner ("This rule has been challenged
 *   N times. Review it?") with Update rule or "Keep as is (reviewed)".
 * - Optional on-page hover badge (off by default).
 */
import { h, render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  SPEC_MATCHES_PHRASE,
  SPEC_STATE_LABELS,
  formatDriftDetail,
  formatRuleOrigin,
  formatSpecReport,
  formatSpecSummary,
  getRuleChallengeStatus,
  type OnSpecConfig,
  type RuleMeta,
  type SpecComponent,
  type SpecStateKind,
  type SpecTaskState
} from '@luci-dev/format/capture';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import {
  Icon,
  IconClose,
  IconCopy,
  IconInfo,
  IconOnSpec,
  IconSuccess,
  IconWarning,
  UI_CSS,
  loadFonts
} from '@luci-dev/ui';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import { ON_SPEC_CSS } from './styles.js';
import { readUiPrefs, UI_PREFS_EVENT } from './theme.js';

export const ON_SPEC_TAG = 'luci-on-spec';

export interface OnSpecCallbacks {
  onExcuse: (input: { componentId: string; reason: string; role: ReviewerRole }) => Promise<void>;
  onUpdateRule: (input: { componentId: string; ruleFile: string; selector: string; role: ReviewerRole }) => Promise<void>;
  onSendBack: (input: { componentId: string; note?: string; role: ReviewerRole }) => Promise<void>;
  onMarkReviewed: (input: { ruleFile: string; role: ReviewerRole }) => Promise<void>;
  onAddRule: (input: { component: SpecComponent }) => Promise<void>;
  onCheckNow: () => Promise<void>;
  onSaveRole: (role: ReviewerRole) => Promise<void>;
  verdictForElement?: (el: Element) => SpecComponent | null;
}

export interface OnSpecStateView {
  state: SpecTaskState;
  rulesMeta: Record<string, RuleMeta>;
  report: string;
  settings: Required<OnSpecConfig>;
  profile: { role: ReviewerRole; saved: boolean };
}

export interface OnSpecMountOptions {
  doc?: Document;
  initial: OnSpecStateView;
  callbacks: OnSpecCallbacks;
}

export interface OnSpecHandle {
  readonly host: HTMLElement;
  update(next: Partial<OnSpecStateView>): void;
  open(): void;
  close(): void;
  destroy(): void;
}

function StateIcon({ state, earned }: { state: SpecStateKind; earned?: boolean }) {
  if (state === 'on-spec') {
    return (
      <span class={earned ? 'os-paw-earned' : undefined}>
        <Icon icon={IconOnSpec} size="compact" />
      </span>
    );
  }
  if (state === 'drift') return <Icon icon={IconWarning} size="compact" />;
  if (state === 'excused') return <Icon icon={IconSuccess} size="compact" />;
  return <Icon icon={IconInfo} size="compact" />;
}

const normalizeRuleKey = (ruleFile: string) => ruleFile.replace(/^\.luci\/design\//, '').replace(/^\/+/, '');

interface PendingRoleAction {
  label: string;
  run: (role: ReviewerRole) => Promise<void>;
}

interface OnSpecViewProps {
  doc: Document;
  data: OnSpecStateView;
  open: boolean;
  setOpen: (v: boolean) => void;
  callbacks: OnSpecCallbacks;
}

function OnSpecView({ doc, data, open, setOpen, callbacks }: OnSpecViewProps) {
  const { state, rulesMeta, report, settings, profile } = data;
  const components = state.components;
  const [side, setSide] = useState<'left' | 'right'>(() => (readUiPrefs(doc).dock === 'left' ? 'right' : 'left'));
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [whyOpenId, setWhyOpenId] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<{ id: string; kind: 'excuse' | 'update' | 'send-back' } | null>(null);
  const [excuseReason, setExcuseReason] = useState('');
  const [sendBackNote, setSendBackNote] = useState('');
  const [pendingRole, setPendingRole] = useState<PendingRoleAction | null>(null);
  const [chosenRole, setChosenRole] = useState<ReviewerRole>(profile.role);

  // Track newly earned On spec IDs so the paw settles once per transition
  const prevStatesRef = useRef<Map<string, SpecStateKind>>(new Map());
  const [earnedIds, setEarnedIds] = useState<Set<string>>(new Set());
  const [pillEarned, setPillEarned] = useState(false);

  // Optional hover badge state (off by default)
  const [hoverInfo, setHoverInfo] = useState<{ state: SpecStateKind; name: string; x: number; y: number } | null>(null);

  useEffect(() => {
    setChosenRole(profile.role);
  }, [profile.role]);

  useEffect(() => {
    const syncDock = () => setSide(readUiPrefs(doc).dock === 'left' ? 'right' : 'left');
    doc.addEventListener(UI_PREFS_EVENT, syncDock);
    return () => doc.removeEventListener(UI_PREFS_EVENT, syncDock);
  }, [doc]);

  useEffect(() => {
    const prev = prevStatesRef.current;
    const newlyEarned = new Set<string>();
    for (const c of components) {
      if (c.state === 'on-spec' && prev.get(c.id) && prev.get(c.id) !== 'on-spec') {
        newlyEarned.add(c.id);
      }
    }
    prevStatesRef.current = new Map(components.map(c => [c.id, c.state]));
    if (newlyEarned.size > 0) {
      setEarnedIds(newlyEarned);
      setPillEarned(true);
      const t = setTimeout(() => { setEarnedIds(new Set()); setPillEarned(false); }, 350);
      return () => clearTimeout(t);
    }
  }, [components]);

  useEffect(() => {
    if (!settings.hoverBadge || !callbacks.verdictForElement) {
      setHoverInfo(null);
      return;
    }
    const onMove = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || target.closest(`[${LUCI_UI_ATTRIBUTE}]`)) {
        setHoverInfo(null);
        return;
      }
      const verdict = callbacks.verdictForElement?.(target);
      if (!verdict) {
        setHoverInfo(null);
        return;
      }
      const r = target.getBoundingClientRect();
      setHoverInfo({
        state: verdict.state,
        name: verdict.name,
        x: Math.max(8, Math.min(r.left, (doc.defaultView?.innerWidth ?? 1200) - 180)),
        y: Math.max(8, r.top - 28)
      });
    };
    const onLeave = () => setHoverInfo(null);
    doc.addEventListener('pointermove', onMove, true);
    doc.addEventListener('pointerleave', onLeave, true);
    return () => {
      doc.removeEventListener('pointermove', onMove, true);
      doc.removeEventListener('pointerleave', onLeave, true);
    };
  }, [doc, settings.hoverBadge, callbacks.verdictForElement]);

  const withRoleCheck = async (label: string, run: (role: ReviewerRole) => Promise<void>) => {
    if (!profile.saved) {
      setPendingRole({ label, run });
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await run(profile.role);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmRoleAndContinue = async () => {
    if (!pendingRole) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await callbacks.onSaveRole(chosenRole);
      const action = pendingRole;
      setPendingRole(null);
      await action.run(chosenRole);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyReport = async () => {
    const md = report || formatSpecReport(state, rulesMeta);
    try {
      await doc.defaultView?.navigator.clipboard?.writeText(md);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMsg('Could not copy to clipboard.');
    }
  };

  const summaryText = formatSpecSummary(components);
  const showPill = components.length > 0 || open;

  return (
    <div class="luci-theme" data-theme={readUiPrefs(doc).theme}>
      {hoverInfo && (
        <div
          class="os-hover-badge"
          data-part="on-spec-hover-badge"
          data-spec-state={hoverInfo.state}
          style={{ left: `${hoverInfo.x}px`, top: `${hoverInfo.y}px` }}
        >
          <StateIcon state={hoverInfo.state} />
          <span>{SPEC_STATE_LABELS[hoverInfo.state]}</span>
        </div>
      )}

      {showPill && (
        <button
          type="button"
          class="os-pill"
          data-part="on-spec-pill"
          data-side={side}
          aria-expanded={open}
          aria-label={`On spec: ${summaryText}`}
          onClick={() => setOpen(!open)}
        >
          <span class={pillEarned ? 'os-paw-earned' : undefined}>
            <Icon icon={IconOnSpec} size="compact" />
          </span>
          <span>{summaryText}</span>
        </button>
      )}

      {open && (
        <div class="os-panel" role="dialog" aria-label="On spec" data-part="on-spec-panel" data-side={side}>
          <div class="os-head">
            <h2 class="os-title">
              <Icon icon={IconOnSpec} size="content" />
              <span>On spec</span>
            </h2>
            <div class="os-head-actions">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-action="check-now"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try { await callbacks.onCheckNow(); } finally { setBusy(false); }
                }}
              >
                Re-check
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-action="copy-spec-report"
                onClick={() => void copyReport()}
              >
                <Icon icon={IconCopy} size="compact" />
                <span>{copied ? 'Copied Spec report' : 'Copy Spec report'}</span>
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-action="close-on-spec"
                aria-label="Close On spec"
                onClick={() => setOpen(false)}
              >
                <Icon icon={IconClose} size="compact" />
              </button>
            </div>
          </div>

          <p class="os-summary" data-part="on-spec-summary">
            {components.length === 0
              ? 'No components checked yet. Save a component rule in Capture or edit a ruled component.'
              : `${summaryText} · ${components.every(c => c.state === 'on-spec') ? SPEC_MATCHES_PHRASE : `Widths: ${state.widths.map(w => `${w}px`).join(', ')}`}`}
          </p>

          {errorMsg && <p class="os-sub" role="alert">{errorMsg}</p>}

          {pendingRole && (
            <div class="os-role-prompt" data-part="role-prompt">
              <strong>Choose your role once</strong>
              <p class="os-sub">Saved locally in <code>~/.luci/profile.json</code> (roles only, never personal names). Used when you Excuse or Update a rule.</p>
              <div class="os-role-choices" role="radiogroup" aria-label="Your role">
                {REVIEWER_ROLES.map(r => (
                  <button
                    key={r}
                    type="button"
                    class={`btn btn-sm ${chosenRole === r ? 'btn-primary' : 'btn-secondary'}`}
                    data-role-choice={r}
                    aria-pressed={chosenRole === r}
                    onClick={() => setChosenRole(r)}
                  >
                    {r}
                  </button>
                ))}
              </div>
              <div class="os-actions">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  data-action="role-confirm"
                  disabled={busy}
                  onClick={() => void confirmRoleAndContinue()}
                >
                  Save role &amp; continue
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  onClick={() => setPendingRole(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {components.length > 0 && (
            <ul class="os-list" data-part="on-spec-list">
              {components.map(comp => {
                const ruleKey = comp.ruleFile ? normalizeRuleKey(comp.ruleFile) : null;
                const meta = ruleKey ? rulesMeta[ruleKey] ?? null : null;
                const challenge = getRuleChallengeStatus(meta);
                const isWhyOpen = whyOpenId === comp.id;
                const isEditingThis = activeAction?.id === comp.id;

                return (
                  <li key={comp.id} class="os-row" data-part="on-spec-row" data-spec-state={comp.state} data-component-id={comp.id}>
                    <div class="os-row-top">
                      <div>
                        <div class="os-comp-name">{comp.name}</div>
                        <div class="os-comp-sel">{comp.selector}</div>
                      </div>
                      <span class="os-badge" data-part="on-spec-state" data-state={comp.state}>
                        <StateIcon state={comp.state} earned={earnedIds.has(comp.id)} />
                        <span>{SPEC_STATE_LABELS[comp.state]}</span>
                      </span>
                    </div>

                    {comp.state === 'on-spec' && (
                      <p class="os-sub">{SPEC_MATCHES_PHRASE}</p>
                    )}

                    {comp.state === 'drift' && (
                      <>
                        {comp.needsHuman && (
                          <p class="os-sub" data-part="needs-human-note">
                            <strong>Needs you</strong> — 2 automatic fix rounds reached. Choose Excuse, Update rule, or Send back.
                          </p>
                        )}
                        {comp.differences.length > 0 && (
                          <ul class="os-diffs">
                            {comp.differences.slice(0, 4).map((d, i) => (
                              <li key={i}>{formatDriftDetail(d)}</li>
                            ))}
                            {comp.differences.length > 4 && (
                              <li>+{comp.differences.length - 4} more differences</li>
                            )}
                          </ul>
                        )}
                        <div class="os-actions" data-part="decision-bar">
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            data-action="excuse-open"
                            onClick={() => {
                              setActiveAction({ id: comp.id, kind: 'excuse' });
                              setExcuseReason('');
                            }}
                          >
                            Excuse
                          </button>
                          {comp.ruleFile && (
                            <button
                              type="button"
                              class="btn btn-secondary btn-sm"
                              data-action="update-rule-open"
                              onClick={() => setActiveAction({ id: comp.id, kind: 'update' })}
                            >
                              Update rule
                            </button>
                          )}
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            data-action="send-back-open"
                            onClick={() => {
                              setActiveAction({ id: comp.id, kind: 'send-back' });
                              setSendBackNote('');
                            }}
                          >
                            Send back
                          </button>
                          {comp.ruleFile && (
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              data-action="why-rule"
                              aria-expanded={isWhyOpen}
                              onClick={() => setWhyOpenId(isWhyOpen ? null : comp.id)}
                            >
                              Why this rule?
                            </button>
                          )}
                        </div>
                      </>
                    )}

                    {comp.state === 'excused' && (
                      <>
                        <p class="os-sub" data-part="excuse-reason">
                          {comp.excuse ? `${comp.excuse.reason} — ${comp.excuse.role}, ${comp.excuse.at.slice(0, 10)}` : 'Excused'}
                        </p>
                        {comp.ruleFile && (
                          <div class="os-actions">
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              data-action="why-rule"
                              aria-expanded={isWhyOpen}
                              onClick={() => setWhyOpenId(isWhyOpen ? null : comp.id)}
                            >
                              Why this rule?
                            </button>
                          </div>
                        )}
                      </>
                    )}

                    {comp.state === 'no-rule' && (
                      <div class="os-actions">
                        <span class="os-sub">No saved rule matches this component.</span>
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-action="add-rule"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try { await callbacks.onAddRule({ component: comp }); } finally { setBusy(false); }
                          }}
                        >
                          Add a rule?
                        </button>
                      </div>
                    )}

                    {challenge.challenged && challenge.message && comp.ruleFile && (
                      <div class="os-challenge" data-part="challenge-banner">
                        <span>{challenge.message}</span>
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            data-action="challenge-update-rule"
                            onClick={() => setActiveAction({ id: comp.id, kind: 'update' })}
                          >
                            Update rule
                          </button>
                          <button
                            type="button"
                            class="btn btn-ghost btn-sm"
                            data-action="mark-reviewed"
                            disabled={busy}
                            onClick={() => void withRoleCheck('Keep as is (reviewed)', async (role) => {
                              await callbacks.onMarkReviewed({ ruleFile: comp.ruleFile!, role });
                            })}
                          >
                            Keep as is (reviewed)
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditingThis && activeAction?.kind === 'excuse' && (
                      <div class="os-inline-box" data-part="excuse-box">
                        <label class="os-sub" for={`excuse-${comp.id}`}>Reason (required)</label>
                        <input
                          id={`excuse-${comp.id}`}
                          type="text"
                          data-part="excuse-input"
                          placeholder="Why is this difference intentional?"
                          value={excuseReason}
                          onInput={(e: Event) => setExcuseReason((e.currentTarget as HTMLInputElement).value)}
                        />
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            data-action="excuse-confirm"
                            disabled={busy || excuseReason.trim().length === 0}
                            onClick={() => void withRoleCheck('Excuse', async (role) => {
                              await callbacks.onExcuse({ componentId: comp.id, reason: excuseReason.trim(), role });
                              setActiveAction(null);
                              setExcuseReason('');
                            })}
                          >
                            Save excuse
                          </button>
                          <button type="button" class="btn btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditingThis && activeAction?.kind === 'update' && comp.ruleFile && (
                      <div class="os-inline-box" data-part="update-rule-confirm-box">
                        <p class="os-sub">Save the current build as the rule for <strong>{comp.name}</strong>? This updates <code>{comp.ruleFile}</code>.</p>
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            data-action="update-rule-confirm"
                            disabled={busy}
                            onClick={() => void withRoleCheck('Update rule', async (role) => {
                              await callbacks.onUpdateRule({
                                componentId: comp.id,
                                ruleFile: comp.ruleFile!,
                                selector: comp.selector,
                                role
                              });
                              setActiveAction(null);
                            })}
                          >
                            Confirm update
                          </button>
                          <button type="button" class="btn btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditingThis && activeAction?.kind === 'send-back' && (
                      <div class="os-inline-box" data-part="send-back-box">
                        <label class="os-sub" for={`sendback-${comp.id}`}>Note for your agent (optional)</label>
                        <input
                          id={`sendback-${comp.id}`}
                          type="text"
                          data-part="send-back-input"
                          placeholder="e.g. Use the 16px token from our spacing scale"
                          value={sendBackNote}
                          onInput={(e: Event) => setSendBackNote((e.currentTarget as HTMLInputElement).value)}
                        />
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            data-action="send-back-confirm"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              setErrorMsg(null);
                              try {
                                await callbacks.onSendBack({
                                  componentId: comp.id,
                                  ...(sendBackNote.trim() ? { note: sendBackNote.trim() } : {}),
                                  role: profile.role
                                });
                                setActiveAction(null);
                                setSendBackNote('');
                              } catch (err) {
                                setErrorMsg(err instanceof Error ? err.message : String(err));
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            Send to agent
                          </button>
                          <button type="button" class="btn btn-ghost btn-sm" onClick={() => setActiveAction(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isWhyOpen && comp.ruleFile && (
                      <div class="os-why" data-part="why-rule-card">
                        <strong>Why this rule?</strong>
                        <span>Rule file: <code>{comp.ruleFile}</code></span>
                        {meta ? (
                          <>
                            <span>Origin: {formatRuleOrigin(meta)}</span>
                            <span>Confirmed by: {meta.confirmedByRole} on {meta.confirmedAt.slice(0, 10)}</span>
                            {meta.history.length > 0 && (
                              <ul class="os-history">
                                {meta.history.slice(-8).map((entry, idx) => (
                                  <li key={idx}>
                                    <strong>{entry.kind}</strong> ({entry.role}, {entry.at.slice(0, 10)})
                                    {entry.reason ? ` — ${entry.reason}` : entry.note ? ` — ${entry.note}` : ''}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </>
                        ) : (
                          <span>Origin: Saved in .luci/design/</span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Mount the calm On spec pill, panel, and optional hover badge in its own shadow root. */
export function mountOnSpec(options: OnSpecMountOptions): OnSpecHandle {
  const doc = options.doc ?? document;
  loadFonts(doc);

  const host = doc.createElement(ON_SPEC_TAG);
  host.setAttribute(LUCI_UI_ATTRIBUTE, '');
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = `${UI_CSS}\n${ON_SPEC_CSS}`;
  const mountEl = doc.createElement('div');
  root.append(style, mountEl);
  doc.documentElement.appendChild(host);

  let data: OnSpecStateView = { ...options.initial };
  let isOpen = false;

  const draw = () => {
    render(
      <OnSpecView
        doc={doc}
        data={data}
        open={isOpen}
        setOpen={(v) => { isOpen = v; draw(); }}
        callbacks={options.callbacks}
      />,
      mountEl
    );
  };

  draw();

  return {
    host,
    update(next) {
      data = { ...data, ...next };
      draw();
    },
    open() {
      isOpen = true;
      draw();
    },
    close() {
      isOpen = false;
      draw();
    },
    destroy() {
      render(null, mountEl);
      host.remove();
    }
  };
}
