/**
 * Figma import review panel for the Luci devtool UI (v0.8, Brief 02).
 * Every status, question, and diff action renders an approved Lucide icon beside
 * a clear word label (never icon or colour alone). All questions and re-import
 * accept/reject decisions belong to the human reviewer.
 */
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  FigmaDiffGroup,
  FigmaDiffItem,
  FigmaLayerOverride,
  FigmaLayerStatus,
  FigmaPendingDiff,
  FigmaQuestion
} from '@luci-dev/format/figma';
import type { ReviewerRole } from '@luci-dev/format/feedback';
import {
  Icon,
  IconAdd,
  IconFigmaDiff,
  IconFigmaQuestion,
  IconImport,
  IconLocalOverride,
  IconNeedsMatch,
  IconRenamed,
  IconSelect,
  IconSuccess,
  IconUndo,
  IconWaitingBuild
} from '@luci-dev/ui';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import { liveSnapshot } from './tools.js';

export interface FigmaMatchedRuleView {
  ruleFile: string;
  layerKey: string;
  label: string;
  fileKey: string;
  nodeId: string;
  status: FigmaLayerStatus;
  component?: string;
  file?: string;
  selector?: string;
  overrides: FigmaLayerOverride[];
}

export interface FigmaStatusView {
  filesCount: number;
  framesCount: number;
  layersCount: number;
  tokensCount: number;
  questionsCount: number;
  pendingDiffCount: number;
  overridesCount: number;
  orphanedCount: number;
  waitingCount: number;
  matchedRules: FigmaMatchedRuleView[];
}

export interface FigmaPanelData {
  status: FigmaStatusView;
  questions: FigmaQuestion[];
  pendingDiff: FigmaPendingDiff | null;
}

export type FigmaDiffDecisionAction =
  | 'accept'
  | 'reject'
  | 'keep-override'
  | 'use-figma'
  | 'remove-override'
  | 'rematch'
  | 'manual'
  | 'remove-rule';

export interface FigmaPanelCallbacks {
  onAnswerQuestion?: (input: {
    questionId: string;
    optionId: string;
    customValue?: string;
    selector?: string;
    component?: string;
    file?: string;
    role: ReviewerRole;
  }) => Promise<void>;
  onDecideDiff?: (input: {
    itemId?: string;
    group?: FigmaDiffGroup;
    action: FigmaDiffDecisionAction;
    rematchTargetKey?: string;
    reason?: string;
    role: ReviewerRole;
  }) => Promise<void>;
}

interface FigmaPanelProps {
  doc: Document;
  data: FigmaPanelData;
  role: ReviewerRole;
  callbacks: FigmaPanelCallbacks;
  onPointingChange?: (pointing: boolean) => void;
}

const GROUP_LABELS: Readonly<Record<FigmaDiffGroup, string>> = {
  'tokens-changed': 'Tokens changed',
  'components-changed': 'Components changed',
  'renamed': 'Renamed',
  'needs-match': 'Needs a match',
  'new-in-figma': 'New in Figma',
  'code-moved': 'Code component moved',
  'local-overrides': 'Local overrides'
};

function GroupIcon({ group }: { group: FigmaDiffGroup }) {
  if (group === 'renamed' || group === 'code-moved') return <Icon icon={IconRenamed} size="compact" />;
  if (group === 'needs-match') return <Icon icon={IconNeedsMatch} size="compact" />;
  if (group === 'new-in-figma') return <Icon icon={IconAdd} size="compact" />;
  if (group === 'local-overrides') return <Icon icon={IconLocalOverride} size="compact" />;
  return <Icon icon={IconFigmaDiff} size="compact" />;
}

function StatusLabel({ status }: { status: FigmaLayerStatus }) {
  if (status === 'orphaned' || status === 'unmatched') {
    return (
      <span class="fg-chip" data-kind="needs-match">
        <Icon icon={IconNeedsMatch} size="compact" />
        <span>Needs a match</span>
      </span>
    );
  }
  if (status === 'waiting-for-build') {
    return (
      <span class="fg-chip" data-kind="waiting-build">
        <Icon icon={IconWaitingBuild} size="compact" />
        <span>Waiting for a build</span>
      </span>
    );
  }
  return (
    <span class="fg-chip" data-kind="imported">
      <Icon icon={IconImport} size="compact" />
      <span>Imported from Figma</span>
    </span>
  );
}

export function FigmaPanel({ doc, data, role, callbacks, onPointingChange }: FigmaPanelProps) {
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [pointingQuestionId, setPointingQuestionId] = useState<string | null>(null);
  const [rejectTargetId, setRejectTargetId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  useEffect(() => {
    onPointingChange?.(pointingQuestionId !== null);
  }, [pointingQuestionId, onPointingChange]);

  useEffect(() => {
    if (!pointingQuestionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPointingQuestionId(null);
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target || target.closest(`[${LUCI_UI_ATTRIBUTE}]`)) return;
      e.preventDefault();
      e.stopPropagation();
      const selector = liveSnapshot(doc).entryFor(target)?.selector || target.tagName.toLowerCase();
      const qId = pointingQuestionId;
      setPointingQuestionId(null);
      setBusy(true);
      setErrMsg(null);
      void callbacks.onAnswerQuestion?.({
        questionId: qId,
        optionId: 'point',
        selector,
        customValue: selector,
        role
      }).catch((err: unknown) => {
        setErrMsg(err instanceof Error ? err.message : String(err));
      }).finally(() => {
        setBusy(false);
      });
    };
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('click', onClick, true);
    return () => {
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('click', onClick, true);
    };
  }, [pointingQuestionId, doc, data.questions, callbacks, role]);

  const answer = async (q: FigmaQuestion, optionId: string, customValue?: string) => {
    if (!callbacks.onAnswerQuestion) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await callbacks.onAnswerQuestion({
        questionId: q.id,
        optionId,
        ...(customValue ? { customValue } : {}),
        role
      });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const decide = async (item: FigmaDiffItem, action: FigmaDiffDecisionAction, reason?: string) => {
    if (!callbacks.onDecideDiff) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await callbacks.onDecideDiff({
        itemId: item.id,
        action,
        ...(reason ? { reason } : {}),
        role
      });
      setRejectTargetId(null);
      setRejectReason('');
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const pendingItems = data.pendingDiff?.items.filter(i => i.decision === 'pending') ?? [];
  const grouped = new Map<FigmaDiffGroup, FigmaDiffItem[]>();
  for (const item of data.pendingDiff?.items ?? []) {
    const arr = grouped.get(item.group) ?? [];
    arr.push(item);
    grouped.set(item.group, arr);
  }

  return (
    <div class="fg-panel" data-part="figma-panel">
      <div class="fg-summary-row">
        <span class="fg-chip" data-kind="imported">
          <Icon icon={IconImport} size="compact" />
          <span>Imported from Figma</span>
        </span>
        <span class="os-sub">
          {data.status.framesCount} frame(s) · {data.status.layersCount} layer(s) · {data.status.tokensCount} token(s)
        </span>
      </div>

      {errMsg && <p class="os-sub" role="alert">{errMsg}</p>}

      {pointingQuestionId && (
        <div class="os-role-prompt" data-part="figma-pointing-banner">
          <div class="fg-chip-row">
            <Icon icon={IconSelect} size="compact" />
            <strong>Click the matching element on this page (Esc to cancel)</strong>
          </div>
          <button type="button" class="btn-ghost btn-sm" onClick={() => setPointingQuestionId(null)}>
            Cancel picker
          </button>
        </div>
      )}

      {data.questions.length > 0 && (
        <section class="fg-section" data-part="figma-questions-section">
          <h3 class="fg-section-title">
            <Icon icon={IconFigmaQuestion} size="compact" />
            <span>Question waiting for you ({data.questions.length})</span>
          </h3>
          <ul class="os-list">
            {data.questions.map(q => (
              <li key={q.id} class="os-row" data-part="figma-question-card" data-question-id={q.id}>
                <p class="fg-prompt">{q.prompt}</p>
                <div class="fg-options">
                  {q.options.map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      class="btn-secondary btn-sm fg-option-btn"
                      data-action="figma-answer-option"
                      data-question-id={q.id}
                      data-option-id={opt.id}
                      disabled={busy}
                      onClick={() => void answer(q, opt.id, opt.value)}
                    >
                      <span>{opt.label}</span>
                      {typeof opt.score === 'number' && (
                        <span class="fg-score">{Math.round(opt.score * 100)}%</span>
                      )}
                      {opt.detail && <span class="fg-opt-detail">{opt.detail}</span>}
                    </button>
                  ))}
                  {q.allowPointOnPage && (
                    <button
                      type="button"
                      class="btn-secondary btn-sm btn-with-ico"
                      data-action="figma-point-element"
                      data-question-id={q.id}
                      disabled={busy}
                      onClick={() => setPointingQuestionId(q.id)}
                    >
                      <Icon icon={IconSelect} size="compact" />
                      <span>Point at it</span>
                    </button>
                  )}
                </div>
                {q.allowCustomInput && (
                  <div class="fg-custom-row">
                    <input
                      type="text"
                      data-part="figma-custom-input"
                      data-question-id={q.id}
                      placeholder="Custom selector or token name"
                      value={customInputs[q.id] ?? ''}
                      onInput={(e: Event) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setCustomInputs(prev => ({ ...prev, [q.id]: val }));
                      }}
                    />
                    <button
                      type="button"
                      class="btn-primary btn-sm"
                      data-action="figma-answer-custom"
                      data-question-id={q.id}
                      disabled={busy || !(customInputs[q.id] ?? '').trim()}
                      onClick={() => void answer(q, 'custom', (customInputs[q.id] ?? '').trim())}
                    >
                      Save answer
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.pendingDiff && data.pendingDiff.items.length > 0 && (
        <section class="fg-section" data-part="figma-diff-section">
          <div class="fg-section-head">
            <h3 class="fg-section-title">
              <Icon icon={IconFigmaDiff} size="compact" />
              <span>Re-import diff ({pendingItems.length} to review)</span>
            </h3>
            {pendingItems.length > 1 && callbacks.onDecideDiff && (
              <button
                type="button"
                class="btn-secondary btn-sm btn-with-ico"
                data-action="figma-accept-all"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErrMsg(null);
                  try {
                    for (const item of pendingItems) {
                      await callbacks.onDecideDiff?.({ itemId: item.id, action: 'accept', role });
                    }
                  } catch (err) {
                    setErrMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Icon icon={IconSuccess} size="compact" />
                <span>Accept all</span>
              </button>
            )}
          </div>

          {[...grouped.entries()].map(([group, items]) => (
            <div key={group} class="fg-diff-group" data-group={group}>
              <div class="fg-group-label">
                <GroupIcon group={group} />
                <span>{GROUP_LABELS[group]} ({items.length})</span>
              </div>
              <ul class="os-list">
                {items.map(item => (
                  <li key={item.id} class="os-row" data-part="figma-diff-item" data-item-id={item.id}>
                    <div class="os-row-top">
                      <strong>{item.title}</strong>
                      {item.decision !== 'pending' && (
                        <span class="fg-chip">{item.decision}</span>
                      )}
                    </div>
                    <p class="os-sub">{item.detail}</p>
                    {item.before !== undefined && item.after !== undefined && (
                      <p class="fg-diff-values">
                        <code>{item.before}</code> -&gt; <code>{item.after}</code>
                      </p>
                    )}
                    {item.decision === 'pending' && (
                      <div class="os-actions">
                        <button
                          type="button"
                          class="btn-secondary btn-sm btn-with-ico"
                          data-action="figma-accept-item"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => void decide(item, item.group === 'local-overrides' ? 'use-figma' : 'accept')}
                        >
                          <Icon icon={IconSuccess} size="compact" />
                          <span>{item.group === 'local-overrides' ? 'Use Figma value' : 'Accept'}</span>
                        </button>
                        <button
                          type="button"
                          class="btn-secondary btn-sm btn-with-ico"
                          data-action="figma-reject-open"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => {
                            if (item.group === 'local-overrides') {
                              void decide(item, 'keep-override');
                            } else {
                              setRejectTargetId(item.id);
                              setRejectReason('');
                            }
                          }}
                        >
                          <Icon icon={IconUndo} size="compact" />
                          <span>{item.group === 'local-overrides' ? 'Keep local override' : 'Reject'}</span>
                        </button>
                      </div>
                    )}
                    {rejectTargetId === item.id && (
                      <div class="os-inline-box" data-part="figma-reject-box">
                        <label class="os-sub" for={`fg-rej-${item.id}`}>Reason (required to keep local override)</label>
                        <input
                          id={`fg-rej-${item.id}`}
                          type="text"
                          data-part="figma-reject-reason"
                          placeholder="Why reject this Figma change?"
                          value={rejectReason}
                          onInput={(e: Event) => setRejectReason((e.currentTarget as HTMLInputElement).value)}
                        />
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn-primary btn-sm"
                            data-action="figma-reject-confirm"
                            data-item-id={item.id}
                            disabled={busy || !rejectReason.trim()}
                            onClick={() => void decide(item, 'reject', rejectReason.trim())}
                          >
                            Reject &amp; keep override
                          </button>
                          <button type="button" class="btn-ghost btn-sm" onClick={() => setRejectTargetId(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}

      {data.status.matchedRules.length > 0 && (
        <section class="fg-section" data-part="figma-rules-section">
          <h3 class="fg-section-title">
            <Icon icon={IconImport} size="compact" />
            <span>Imported rules ({data.status.matchedRules.length})</span>
          </h3>
          <ul class="os-list">
            {data.status.matchedRules.map(rule => (
              <li key={rule.layerKey} class="os-row" data-part="figma-rule-row">
                <div class="os-row-top">
                  <strong>{rule.label}</strong>
                  <StatusLabel status={rule.status} />
                </div>
                <span class="os-comp-sel">{rule.ruleFile}</span>
                {rule.overrides.length > 0 && (
                  <div class="fg-overrides-list">
                    {rule.overrides.map((ov, idx) => (
                      <div key={idx} class="fg-override-item">
                        <span class="fg-chip" data-kind="local-override">
                          <Icon icon={IconLocalOverride} size="compact" />
                          <span>Local override</span>
                        </span>
                        <span>
                          {ov.part} {ov.property}: <code>{ov.localValue}</code> (Figma: <code>{ov.figmaValue}</code>) - {ov.reason}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.questions.length === 0 && !data.pendingDiff?.items.length && data.status.matchedRules.length === 0 && (
        <p class="os-sub">No Figma imports yet. Ask your agent to import a frame using get_figma_import_script and import_design.</p>
      )}
    </div>
  );
}
