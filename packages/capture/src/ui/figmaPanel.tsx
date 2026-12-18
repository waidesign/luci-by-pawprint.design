/**
 * Figma import review panel for the Luci devtool UI (v0.8, Brief 02).
 * Every status, question, and diff action renders an approved Lucide icon beside
 * a clear word label (never icon or colour alone). All questions and re-import
 * accept/reject decisions belong to the human reviewer.
 */
import { h } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  FIGMA_ERROR_CODES,
  type FigmaDiffGroup,
  type FigmaDiffItem,
  type FigmaLayerOverride,
  type FigmaLayerSizeHint,
  type FigmaLayerStatus,
  type FigmaMatchHow,
  type FigmaPendingDiff,
  type FigmaQuestion,
  type FigmaQuestionOption
} from '@luci-dev/format/figma';
import type { ReviewerRole } from '@luci-dev/format/feedback';
import {
  Badge,
  Icon,
  IconFigmaQuestion,
  IconImport,
  IconLocalOverride,
  IconNeedsMatch,
  IconSelect,
  IconSuccess,
  IconUndo,
  IconWaitingBuild
} from '@luci-dev/ui';
import { LUCI_UI_ATTRIBUTE } from '../dom.js';
import { stableMatchForElement } from './specWatcher.js';
import type { FigmaPickRequest } from './toolbar.js';
import { liveSnapshot } from './tools.js';

export interface FigmaMatchedRuleView {
  ruleFile: string;
  layerKey: string;
  label: string;
  fileKey: string;
  nodeId: string;
  status: FigmaLayerStatus;
  how?: FigmaMatchHow;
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
  layerSizes?: Record<string, FigmaLayerSizeHint>;
}

export type FigmaDiffDecisionAction =
  | 'accept'
  | 'reject'
  | 'keep-override'
  | 'use-figma'
  | 'remove-override'
  | 'rematch'
  | 'manual'
  | 'remove-rule'
  | 'restore-removed'
  | 'keep-removed';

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
    confirmSwap?: boolean;
    reason?: string;
    role: ReviewerRole;
  }) => Promise<void>;
  onChangeLayerMatch?: (input: {
    layerKey: string;
    component?: string;
    selector?: string;
    role: ReviewerRole;
  }) => Promise<void>;
  onStartPicker?: (req: FigmaPickRequest) => void;
  onCancelPicker?: () => void;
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
  'back-in-figma': 'Back in Figma',
  'removed-in-luci': 'Removed in Luci',
  'needs-match': 'Needs a match',
  'new-in-figma': 'New in Figma',
  'code-moved': 'Code component moved',
  'local-overrides': 'Local overrides'
};

const DECISION_LABELS: Readonly<Record<Exclude<FigmaDiffItem['decision'], 'pending'>, string>> = {
  accepted: 'Accepted',
  rejected: 'Rejected',
  'kept-override': 'Local override kept',
  'used-figma': 'Figma value used',
  rematched: 'Matched again',
  removed: 'Rule removed',
  manual: 'Kept as manual rule',
  restored: 'Restored',
  'kept-removed': 'Kept removed'
};

function StatusLabel({ status }: { status: FigmaLayerStatus }) {
  if (status === 'orphaned') {
    return (
      <Badge class="fg-chip" data-kind="needs-match">
        <Icon icon={IconNeedsMatch} size="compact" />
        <span>Needs a match</span>
      </Badge>
    );
  }
  if (status === 'unmatched') {
    return (
      <Badge class="fg-chip" data-kind="question-waiting">
        <Icon icon={IconFigmaQuestion} size="compact" />
        <span>Question waiting for you</span>
      </Badge>
    );
  }
  if (status === 'waiting-for-build') {
    return (
      <Badge class="fg-chip" data-kind="waiting-build">
        <Icon icon={IconWaitingBuild} size="compact" />
        <span>Waiting for a build</span>
      </Badge>
    );
  }
  return (
    <Badge class="fg-chip" data-kind="imported">
      <Icon icon={IconImport} size="compact" />
      <span>Imported from Figma</span>
    </Badge>
  );
}

export function PointingBanner({ onCancel }: { onCancel: () => void }) {
  return (
    <div class="confirm-card fg-pointing-banner" data-part="figma-pointing-banner">
      <div class="os-row-top">
        <p class="os-sub">
          <strong>Hover and click the matching element. Press ↑ to select the element around it. Esc cancels.</strong>
        </p>
        <button
          type="button"
          class="btn-ghost btn-sm"
          data-action="figma-point-cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

// The tooltip only repeats a label that is fully readable, and a cut-off name still needs its full text (decision of 1 Dec).
function FigmaAnswerOption({
  doc,
  questionId,
  opt,
  busy,
  onSelect
}: {
  doc: Document;
  questionId: string;
  opt: FigmaQuestionOption;
  busy: boolean;
  onSelect: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const detailRef = useRef<HTMLSpanElement | null>(null);
  const [cutOff, setCutOff] = useState(false);

  const scoreText = typeof opt.score === 'number' ? `${Math.round(opt.score * 100)}%` : '';
  const fullText = [opt.label, scoreText, opt.detail].filter(Boolean).join(' · ');

  useLayoutEffect(() => {
    const measure = () => {
      const labelEl = labelRef.current;
      const detailEl = detailRef.current;
      const next =
        (labelEl !== null && labelEl.scrollWidth > labelEl.clientWidth) ||
        (detailEl !== null && detailEl.scrollWidth > detailEl.clientWidth);
      setCutOff(prev => (prev === next ? prev : next));
    };
    measure();
    const RO = (doc.defaultView as unknown as { ResizeObserver?: typeof ResizeObserver } | null)?.ResizeObserver;
    const btnEl = btnRef.current;
    if (!RO || !btnEl) return;
    const observer = new RO(measure);
    observer.observe(btnEl);
    if (labelRef.current) observer.observe(labelRef.current);
    if (detailRef.current) observer.observe(detailRef.current);
    return () => observer.disconnect();
  }, [doc, opt.label, opt.score, opt.detail]);

  return (
    <button
      ref={btnRef}
      type="button"
      class="btn-secondary btn-sm fg-option-btn"
      data-action="figma-answer-option"
      data-question-id={questionId}
      data-option-id={opt.id}
      {...(cutOff ? { 'data-tip': fullText, 'data-tip-pos': 'above' } : {})}
      aria-label={fullText}
      disabled={busy}
      onClick={onSelect}
    >
      <span ref={labelRef} class="fg-opt-label">{opt.label}</span>
      {typeof opt.score === 'number' && (
        <span class="fg-score">{scoreText}</span>
      )}
      {opt.detail && <span ref={detailRef} class="fg-opt-detail">{opt.detail}</span>}
    </button>
  );
}

export function FigmaPanel({ doc, data, role, callbacks, onPointingChange }: FigmaPanelProps) {
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [pointingQuestionId, setPointingQuestionId] = useState<string | null>(null);
  const [pointingLayerKey, setPointingLayerKey] = useState<string | null>(null);
  const [rejectTargetId, setRejectTargetId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [removeConfirmId, setRemoveConfirmId] = useState<string | null>(null);
  const [swapConfirm, setSwapConfirm] = useState<{ itemId: string; targetKey: string; message: string } | null>(null);
  const [changeLayerKey, setChangeLayerKey] = useState<string | null>(null);
  const [changeValue, setChangeValue] = useState('');

  useEffect(() => {
    onPointingChange?.(pointingQuestionId !== null || pointingLayerKey !== null);
  }, [pointingQuestionId, pointingLayerKey, onPointingChange]);

  useEffect(() => {
    if (callbacks.onStartPicker || (!pointingQuestionId && !pointingLayerKey)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPointingQuestionId(null);
        setPointingLayerKey(null);
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target || target.closest(`[${LUCI_UI_ATTRIBUTE}]`)) return;
      e.preventDefault();
      e.stopPropagation();
      const pickedMatch = stableMatchForElement(target, doc);
      const selector = pickedMatch.selector || (!pickedMatch.component ? (liveSnapshot(doc).entryFor(target)?.selector || target.tagName.toLowerCase()) : undefined);
      const component = pickedMatch.component;
      const qId = pointingQuestionId;
      const lKey = pointingLayerKey;
      setPointingQuestionId(null);
      setPointingLayerKey(null);
      setBusy(true);
      setErrMsg(null);
      const run = qId
        ? callbacks.onAnswerQuestion?.({
            questionId: qId,
            optionId: 'point',
            ...(selector ? { selector } : {}),
            ...(component ? { component } : {}),
            ...(component ? { customValue: component } : {}),
            role
          })
        : lKey
          ? callbacks.onChangeLayerMatch?.({
              layerKey: lKey,
              ...(component ? { component } : {}),
              ...(selector ? { selector } : {}),
              role
            }).then(() => {
              setChangeLayerKey(null);
              setChangeValue('');
            })
          : undefined;
      void Promise.resolve(run).catch((err: unknown) => {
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
  }, [pointingQuestionId, pointingLayerKey, doc, data.questions, callbacks, role]);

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

  const decide = async (
    item: FigmaDiffItem,
    action: FigmaDiffDecisionAction,
    reason?: string,
    rematchTargetKey?: string,
    confirmSwap?: boolean
  ) => {
    if (!callbacks.onDecideDiff) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await callbacks.onDecideDiff({
        itemId: item.id,
        action,
        ...(rematchTargetKey ? { rematchTargetKey } : {}),
        ...(confirmSwap ? { confirmSwap: true } : {}),
        ...(reason ? { reason } : {}),
        role
      });
      setRejectTargetId(null);
      setRejectReason('');
      setRemoveConfirmId(null);
      setSwapConfirm(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: unknown } | null)?.code;
      if (action === 'rematch' && rematchTargetKey && !confirmSwap && code === FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED) {
        setSwapConfirm({ itemId: item.id, targetKey: rematchTargetKey, message: msg });
      } else {
        setErrMsg(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const pendingItems = data.pendingDiff?.items.filter(i => i.decision === 'pending') ?? [];
  const acceptEligibleItems = pendingItems.filter(i => i.group !== 'needs-match' && i.group !== 'local-overrides' && i.group !== 'removed-in-luci');
  const grouped = new Map<FigmaDiffGroup, FigmaDiffItem[]>();
  for (const item of data.pendingDiff?.items ?? []) {
    const arr = grouped.get(item.group) ?? [];
    arr.push(item);
    grouped.set(item.group, arr);
  }

  const isCompactPointing = Boolean((pointingQuestionId || pointingLayerKey) && callbacks.onStartPicker);

  return (
    <div class="fg-panel" data-part="figma-panel">
      {!isCompactPointing && (
        <div class="fg-summary-row">
          <Badge class="fg-chip" data-kind="imported">
            <Icon icon={IconImport} size="compact" />
            <span>Imported from Figma</span>
          </Badge>
          <span class="os-sub" data-part="figma-summary-counts">
            {data.status.framesCount} {data.status.framesCount === 1 ? 'frame' : 'frames'} · {data.status.layersCount} {data.status.layersCount === 1 ? 'layer' : 'layers'} · {data.status.tokensCount} {data.status.tokensCount === 1 ? 'token' : 'tokens'}
          </span>
        </div>
      )}

      {errMsg && <p class="os-sub" role="alert">{errMsg}</p>}

      {(pointingQuestionId || pointingLayerKey) && (
        <PointingBanner
          onCancel={() => {
            callbacks.onCancelPicker?.();
            setPointingQuestionId(null);
            setPointingLayerKey(null);
          }}
        />
      )}

      {!isCompactPointing && data.questions.length > 0 && (
        <section class="fg-section" data-part="figma-questions-section">
          <h3 class="fg-section-title">
            <span>Question waiting for you ({data.questions.length})</span>
          </h3>
          <ul class="os-list">
            {data.questions.map(q => (
              <li key={q.id} class="os-row" data-part="figma-question-card" data-question-id={q.id}>
                <p class="fg-prompt">{q.prompt}</p>
                <div class="fg-options">
                  {q.options.map(opt => (
                    <FigmaAnswerOption
                      key={opt.id}
                      doc={doc}
                      questionId={q.id}
                      opt={opt}
                      busy={busy}
                      onSelect={() => void answer(q, opt.id, opt.value)}
                    />
                  ))}
                  {q.allowPointOnPage && (
                    <button
                      type="button"
                      class="btn-secondary btn-sm btn-with-ico"
                      data-action="figma-point-element"
                      data-question-id={q.id}
                      disabled={busy}
                      onClick={() => {
                        const hint = data.layerSizes?.[q.targetId];
                        const label = hint?.label ?? q.prompt.replace(/^Which part of your app builds\s+"?|"?\??$/g, '').slice(0, 60);
                        const sizes = hint?.sizes ?? [];
                        setPointingQuestionId(q.id);
                        callbacks.onStartPicker?.({
                          label,
                          sizes,
                          onConfirm: async (selector, match) => {
                            setPointingQuestionId(null);
                            const sel = match?.selector || selector || undefined;
                            const comp = match?.component || undefined;
                            await callbacks.onAnswerQuestion?.({
                              questionId: q.id,
                              optionId: 'point',
                              ...(sel ? { selector: sel } : {}),
                              ...(comp ? { component: comp, customValue: comp } : {}),
                              role
                            });
                          },
                          onCancel: () => setPointingQuestionId(null)
                        });
                      }}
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

      {!isCompactPointing && data.pendingDiff && data.pendingDiff.items.length > 0 && (
        <section class="fg-section" data-part="figma-diff-section">
          <div class="fg-section-head">
            <h3 class="fg-section-title">
              <span>{pendingItems.length > 0 ? `Re-import diff (${pendingItems.length} to review)` : 'Re-import diff'}</span>
            </h3>
            {acceptEligibleItems.length > 1 && callbacks.onDecideDiff && (
              <button
                type="button"
                class="btn-secondary btn-sm btn-with-ico"
                data-action="figma-accept-all"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErrMsg(null);
                  try {
                    for (const item of acceptEligibleItems) {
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
                <span>{GROUP_LABELS[group]} ({items.length})</span>
              </div>
              <ul class="os-list">
                {items.map(item => (
                  <li key={item.id} class="os-row" data-part="figma-diff-item" data-item-id={item.id}>
                    <div class="os-row-top">
                      <strong>{item.title}</strong>
                      {item.decision !== 'pending' && (
                        <Badge class="fg-chip">{DECISION_LABELS[item.decision] ?? item.decision}</Badge>
                      )}
                    </div>
                    <p class="os-sub">{item.detail}</p>
                    {item.decision === 'pending' && item.group === 'needs-match' && (
                      <div class="os-actions" data-part="figma-needs-match-actions">
                        {(item.suggestions ?? []).map(s => (
                          <button
                            key={s.id}
                            type="button"
                            class="btn-secondary btn-sm btn-with-ico"
                            data-action="figma-use-this-one"
                            data-item-id={item.id}
                            data-target-key={s.value ?? ''}
                            disabled={busy || !s.value}
                            onClick={() => void decide(item, 'rematch', undefined, s.value)}
                          >
                            <Icon icon={IconSuccess} size="compact" />
                            <span>Use this one: {s.label}</span>
                          </button>
                        ))}
                        <button
                          type="button"
                          class="btn-secondary btn-sm btn-with-ico"
                          data-action="figma-keep-manual"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => void decide(item, 'manual')}
                        >
                          <Icon icon={IconImport} size="compact" />
                          <span>Keep as a manual rule</span>
                        </button>
                        <button
                          type="button"
                          class="btn-danger-text btn-sm btn-with-ico"
                          data-action="figma-remove-rule-open"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => setRemoveConfirmId(item.id)}
                        >
                          <Icon icon={IconUndo} size="compact" />
                          <span>Remove the rule</span>
                        </button>
                      </div>
                    )}
                    {removeConfirmId === item.id && (
                      <div class="confirm-card" data-part="figma-remove-confirm-box">
                        <p class="os-sub">Remove this rule file and forget this Figma layer?</p>
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn-danger btn-sm"
                            data-action="figma-remove-rule-confirm"
                            data-item-id={item.id}
                            disabled={busy}
                            onClick={() => void decide(item, 'remove-rule')}
                          >
                            Remove
                          </button>
                          <button type="button" class="btn-ghost btn-sm" onClick={() => setRemoveConfirmId(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {swapConfirm?.itemId === item.id && (
                      <div class="confirm-card" data-part="figma-swap-confirm-box">
                        <p class="os-sub">{swapConfirm.message}</p>
                        <div class="os-actions">
                          <button
                            type="button"
                            class="btn-primary btn-sm"
                            data-action="figma-swap-confirm"
                            data-item-id={item.id}
                            disabled={busy}
                            onClick={() => void decide(item, 'rematch', undefined, swapConfirm.targetKey, true)}
                          >
                            Confirm swap
                          </button>
                          <button type="button" class="btn-ghost btn-sm" onClick={() => setSwapConfirm(null)}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {item.decision === 'pending' && item.group === 'removed-in-luci' && (
                      <div class="os-actions" data-part="figma-removed-actions">
                        <button
                          type="button"
                          class="btn-primary btn-sm"
                          data-action="figma-restore-removed"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => void decide(item, 'restore-removed')}
                        >
                          Restore
                        </button>
                        <button
                          type="button"
                          class="btn-secondary btn-sm"
                          data-action="figma-keep-removed"
                          data-item-id={item.id}
                          disabled={busy}
                          onClick={() => void decide(item, 'keep-removed')}
                        >
                          Keep removed
                        </button>
                      </div>
                    )}
                    {item.decision === 'pending' && item.group !== 'needs-match' && item.group !== 'removed-in-luci' && (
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
                      <div class="confirm-card" data-part="figma-reject-box">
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

      {!isCompactPointing && data.status.matchedRules.length > 0 && (
        <section class="fg-section" data-part="figma-rules-section">
          <h3 class="fg-section-title">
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
                {rule.how === 'name' && rule.status === 'matched' && (
                  <div class="os-actions" data-part="figma-matched-by-name">
                    <span class="os-sub">Matched by name ({rule.component || rule.selector || 'matched'})</span>
                    <button
                      type="button"
                      class="btn-ghost btn-sm"
                      data-action="figma-change-match"
                      data-layer-key={rule.layerKey}
                      disabled={busy}
                      onClick={() => {
                        setChangeLayerKey(rule.layerKey);
                        setChangeValue(rule.component || rule.selector || '');
                      }}
                    >
                      Change
                    </button>
                  </div>
                )}
                {changeLayerKey === rule.layerKey && (
                  <div class="confirm-card" data-part="figma-change-match-box">
                    <label class="os-sub" for={`fg-chg-${rule.layerKey}`}>Component name or CSS selector</label>
                    <input
                      id={`fg-chg-${rule.layerKey}`}
                      type="text"
                      data-part="figma-change-match-input"
                      placeholder="Component name or CSS selector"
                      value={changeValue}
                      onInput={(e: Event) => setChangeValue((e.currentTarget as HTMLInputElement).value)}
                    />
                    <div class="os-actions">
                      <button
                        type="button"
                        class="btn-secondary btn-sm btn-with-ico"
                        data-action="figma-change-point"
                        disabled={busy}
                        onClick={() => {
                          const hint = data.layerSizes?.[rule.layerKey];
                          const label = hint?.label ?? rule.label;
                          const sizes = hint?.sizes ?? [];
                          setPointingLayerKey(rule.layerKey);
                          callbacks.onStartPicker?.({
                            label,
                            sizes,
                            onConfirm: async (selector, match) => {
                              setPointingLayerKey(null);
                              const sel = match?.selector || selector || undefined;
                              const comp = match?.component || undefined;
                              await callbacks.onChangeLayerMatch?.({
                                layerKey: rule.layerKey,
                                ...(comp ? { component: comp } : {}),
                                ...(sel ? { selector: sel } : {}),
                                role
                              });
                              setChangeLayerKey(null);
                              setChangeValue('');
                            },
                            onCancel: () => setPointingLayerKey(null)
                          });
                        }}
                      >
                        <Icon icon={IconSelect} size="compact" />
                        <span>Point at it</span>
                      </button>
                      <button
                        type="button"
                        class="btn-primary btn-sm"
                        data-action="figma-change-save"
                        disabled={busy || !changeValue.trim()}
                        onClick={async () => {
                          const raw = changeValue.trim();
                          if (!raw || !callbacks.onChangeLayerMatch) return;
                          setBusy(true);
                          setErrMsg(null);
                          try {
                            const isSelector = /^[.#\[]|[\s>+~:]/.test(raw);
                            await callbacks.onChangeLayerMatch({
                              layerKey: rule.layerKey,
                              ...(isSelector ? { selector: raw } : { component: raw }),
                              role
                            });
                            setChangeLayerKey(null);
                            setChangeValue('');
                          } catch (err) {
                            setErrMsg(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Save match
                      </button>
                      <button type="button" class="btn-ghost btn-sm" onClick={() => setChangeLayerKey(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {rule.overrides.length > 0 && (
                  <div class="fg-overrides-list">
                    {rule.overrides.map((ov, idx) => (
                      <div key={idx} class="fg-override-item">
                        <Badge brand class="fg-chip" data-kind="local-override">
                          <Icon icon={IconLocalOverride} size="compact" />
                          <span>Local override</span>
                        </Badge>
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

      {!isCompactPointing && data.questions.length === 0 && !data.pendingDiff?.items.length && data.status.matchedRules.length === 0 && (
        <p class="os-sub">No Figma imports yet. Ask your agent to import a frame using get_figma_import_script and import_design.</p>
      )}
    </div>
  );
}
