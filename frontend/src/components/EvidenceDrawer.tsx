import React, { useEffect, useMemo, useState } from 'react';
import { V6_LABEL } from '../types/v6';
import {
  EvidenceKindTag,
  EvidenceTierBadge,
  RiskRedlineBar,
  VerdictTag,
} from './StatusPill';
import {
  AgentVerdict,
  DecisionSubmitPayload,
  EntryField,
  ExperienceDecisionPayload,
  ExperienceErrorType,
  ExperienceProposePayload,
  ExperienceRecord,
  MockEvidence,
  QualityFeedbackEvent,
  QualityFeedbackSubmitPayload,
} from '../types/verification';

interface EvidenceDrawerProps {
  runId?: string;
  field: EntryField;
  readOnly: boolean;
  reviewerName: string;
  focusedEvidenceId?: string | null;
  feedbackByEvidence: Record<string, QualityFeedbackEvent[]>;
  experiences: ExperienceRecord[];
  hasNextPendingField?: boolean;
  onCompareVersions?: () => void;
  onCollapse: () => void;
  onSubmitDecision: (fieldId: string, payload: DecisionSubmitPayload) => Promise<void> | void;
  onNextPendingField?: () => void;
  onSubmitQualityFeedback: (
    evidenceId: string,
    payload: QualityFeedbackSubmitPayload,
  ) => Promise<void>;
  onRevokeQualityFeedback: (
    feedbackId: string,
    reviewer: string,
    rationale: string,
  ) => Promise<void>;
  onProposeExperience: (payload: ExperienceProposePayload) => Promise<void>;
  onDecideExperience: (
    experienceId: string,
    payload: ExperienceDecisionPayload,
  ) => Promise<void>;
}

interface GroupedConflictOption {
  candidateValue: string;
  statement?: string;
  primaryEvidenceId: string;
  firstVersionLabel: string;
  evidences: MockEvidence[];
}

const EXPERIENCE_ERROR_LABELS: Record<ExperienceErrorType, string> = {
  same_name: '重名混淆',
  alias: '别名映射',
  date_semantics: '日期口径差异',
  historic_migration: '历史迁移/借调',
  republication: '转载/二次引述',
  insufficient_evidence: '证据缺失口径',
};

function renderHighlightedExcerpt(
  excerpt: string,
  highlightText: string | undefined,
  verdict: AgentVerdict,
): React.ReactNode {
  if (!highlightText) return excerpt;
  const idx = excerpt.indexOf(highlightText);
  if (idx === -1) return excerpt;

  const markClass =
    verdict === 'conflict'
      ? 'bg-transparent font-semibold text-[var(--status-conflict)]'
      : verdict === 'update'
        ? 'bg-transparent font-semibold text-[var(--status-update)]'
        : 'bg-transparent font-semibold text-[var(--ink-primary)]';

  const before = excerpt.slice(0, idx);
  const match = excerpt.slice(idx, idx + highlightText.length);
  const after = excerpt.slice(idx + highlightText.length);

  return (
    <>
      {before}
      <mark className={markClass}>{match}</mark>
      {after}
    </>
  );
}

export const EvidenceDrawer: React.FC<EvidenceDrawerProps> = ({
  runId,
  field,
  readOnly,
  reviewerName,
  focusedEvidenceId,
  feedbackByEvidence,
  experiences,
  hasNextPendingField = false,
  onCompareVersions,
  onCollapse,
  onSubmitDecision,
  onNextPendingField,
  onSubmitQualityFeedback,
  onRevokeQualityFeedback,
  onProposeExperience,
  onDecideExperience,
}) => {
  const isConflict = field.agentVerdict === 'conflict';
  const isUpdate = field.agentVerdict === 'update';
  const isInsufficient = field.agentVerdict === 'insufficient';
  const isUnchanged = field.agentVerdict === 'unchanged';

  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string>('');
  const [selectedFactValue, setSelectedFactValue] = useState<string>('');
  const [rationale, setRationale] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);

  const [expOpen, setExpOpen] = useState<boolean>(false);
  const [showExpForm, setShowExpForm] = useState<boolean>(false);
  const [expErrorType, setExpErrorType] = useState<ExperienceErrorType>('date_semantics');
  const [expScenario, setExpScenario] = useState<string>('');
  const [expCorrection, setExpCorrection] = useState<string>('');
  const [expRule, setExpRule] = useState<string>('');
  const [expKeywords, setExpKeywords] = useState<string>('');

  useEffect(() => {
    setSelectedEvidenceId(field.decision?.chosenEvidenceId ?? '');
    setSelectedFactValue(field.decision?.chosenValue ?? '');
    setRationale(field.decision?.rationale ?? '');
  }, [field.id, field.decision?.chosenEvidenceId, field.decision?.chosenValue, field.decision?.rationale]);

  useEffect(() => {
    if (!focusedEvidenceId) return;
    const el = document.getElementById(`ev-card-${focusedEvidenceId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusedEvidenceId]);

  const groupedConflictOptions = useMemo<GroupedConflictOption[]>(() => {
    if (!isConflict) return [];
    if (field.conflictVariants?.length) {
      return field.conflictVariants.flatMap((variant) => {
        const evidences = field.evidences.filter((ev) => variant.evidenceIds.includes(ev.id));
        if (evidences.length === 0) return [];
        return [{
          candidateValue: variant.value,
          statement: variant.statement,
          primaryEvidenceId: evidences[0].id,
          firstVersionLabel: evidences[0].versionLabel,
          evidences,
        }];
      });
    }
    const groups = new Map<string, GroupedConflictOption>();
    for (const ev of field.evidences) {
      const existing = groups.get(ev.candidateValue);
      if (existing) {
        existing.evidences.push(ev);
      } else {
        const variant = field.conflictVariants?.find((v) => v.value === ev.candidateValue);
        groups.set(ev.candidateValue, {
          candidateValue: ev.candidateValue,
          statement: variant?.statement,
          primaryEvidenceId: ev.id,
          firstVersionLabel: ev.versionLabel,
          evidences: [ev],
        });
      }
    }
    return Array.from(groups.values());
  }, [field.evidences, field.conflictVariants, isConflict]);

  const trimmedRationale = rationale.trim();
  const hasDecision = Boolean(field.decision);

  const canAccept = (() => {
    if (readOnly) return false;
    if (isConflict) {
      return Boolean(selectedEvidenceId) && trimmedRationale.length > 0;
    }
    if (isInsufficient) {
      return false;
    }
    return true;
  })();

  const canReject = (() => {
    if (readOnly) return false;
    if (isConflict) {
      return trimmedRationale.length > 0;
    }
    return true;
  })();

  const handleActionSubmit = async (outcome: DecisionSubmitPayload['outcome']) => {
    setSubmitting(true);
    try {
      if (outcome === 'accepted') {
        if (isConflict) {
          const chosen = field.evidences.find((e) => e.id === selectedEvidenceId);
          if (!chosen) return;
          await onSubmitDecision(field.id, {
            outcome: 'accepted',
            chosenEvidenceId: chosen.id,
            chosenValue: selectedFactValue,
            rationale: trimmedRationale,
            previousId: field.latestReviewId,
            reviewer: reviewerName,
          });
          return;
        }
        await onSubmitDecision(field.id, {
          outcome: 'accepted',
          chosenValue: field.candidateDisplay,
          chosenEvidenceId: field.evidences[0]?.id,
          rationale:
            trimmedRationale ||
            (isUnchanged ? '确认与来源一致。' : `采信候选值「${field.candidateDisplay}」。`),
          previousId: field.latestReviewId,
          reviewer: reviewerName,
        });
        return;
      }

      if (outcome === 'rejected') {
        await onSubmitDecision(field.id, {
          outcome: 'rejected',
          rationale: trimmedRationale || '退回候选修订，保留原值。',
          previousId: field.latestReviewId,
          reviewer: reviewerName,
        });
        return;
      }

      if (outcome === 'deferred') {
        await onSubmitDecision(field.id, {
          outcome: 'deferred',
          rationale: trimmedRationale || '暂标记待考，待补充核查。',
          previousId: field.latestReviewId,
          reviewer: reviewerName,
        });
        return;
      }

      if (outcome === 'needs_recheck') {
        await onSubmitDecision(field.id, {
          outcome: 'needs_recheck',
          rationale: trimmedRationale || '证据需补检复核，已提交重新检查。',
          previousId: field.latestReviewId,
          reviewer: reviewerName,
        });
        return;
      }

      if (outcome === 'reset') {
        await onSubmitDecision(field.id, {
          outcome: 'reset',
          rationale: '人工撤销当前审核决定，恢复待处理。',
          previousId: field.latestReviewId,
          reviewer: reviewerName,
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleProposeExperienceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!runId || !field.latestReviewId || !expScenario.trim() || !expRule.trim()) return;
    await onProposeExperience({
      runId,
      fieldKey: field.key ?? field.id,
      reviewId: field.latestReviewId,
      evidenceIds: field.evidences.map((ev) => ev.id),
      errorType: expErrorType,
      scenario: expScenario.trim(),
      correction: expCorrection.trim() || expRule.trim(),
      rule: expRule.trim(),
      keywords: expKeywords
        .split(/[,，\s]+/)
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 6),
      proposedBy: 'human',
    });
    setExpScenario('');
    setExpCorrection('');
    setExpRule('');
    setExpKeywords('');
    setShowExpForm(false);
  };

  const gatedHint = (() => {
    if (readOnly) return '当前身份为只读受限状态，请登录评审员账号后提交裁决。';
    if (hasDecision) return null;
    if (isInsufficient) return '证据不足，仅支持退回、待考或补检';
    if (isConflict && (!selectedEvidenceId || trimmedRationale.length === 0)) {
      return '选择版本并填写依据可接受，仅填依据可退回';
    }
    return null;
  })();

  const jumpToAdjudication = () => {
    document
      .getElementById('drawer-adjudication-section')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <aside
      aria-label="证据抽屉"
      className="max-h-[60dvh] w-full shrink-0 bg-white border-t xl:h-full xl:max-h-none xl:w-[360px] xl:border-l xl:border-t-0 border-[var(--border-hairline)] flex flex-col overflow-hidden"
    >
      {/* Pure-White 48px Header */}
      <div className="h-12 px-5 bg-white border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)] truncate">
            证据 · {field.label}
          </h2>
          <VerdictTag verdict={field.agentVerdict} />
          <EvidenceTierBadge tier={field.evidenceTier} />
        </div>

        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起证据抽屉"
          className="px-2 py-1 rounded-[4px] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition-colors shrink-0"
        >
          收起
        </button>
      </div>

      {/* Original Value Context + Quick Jump */}
      <div className="px-5 py-2.5 bg-white border-b border-[var(--border-hairline)] flex items-center justify-between gap-3 text-[12px] text-[var(--ink-secondary)] shrink-0">
        <span className="truncate" title={field.originalValue}>
          当前原值：<span className="text-[var(--ink-primary)]">{field.originalValue}</span> ·{' '}
          {field.evidences.length} 条{field.evidences[0]?.evidenceKind === 'test_fixture' ? '夹具' : ''}证据
        </span>
        {field.evidences.length >= 2 && (
          <button
            type="button"
            onClick={jumpToAdjudication}
            className="text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75 whitespace-nowrap shrink-0"
          >
            跳至人工裁决
          </button>
        )}
      </div>

      {/* Flat Hairline-Divided Pure-White Inspector Body */}
      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]">
        {onCompareVersions && (
          <div className="px-5 py-2.5 text-[12.5px]">
            <button type="button" className="underline underline-offset-2" onClick={onCompareVersions}>对比近两轮证据原文</button>
            <p className="text-[var(--ink-secondary)]">{V6_LABEL}</p>
          </div>
        )}
        {/* Mandatory Review / Risk Redline Banner */}
        {(field.riskLevel === 'mandatory_human_review' ||
          (field.riskFlags && field.riskFlags.length > 0)) && (
          <div className="px-5 py-3">
            <RiskRedlineBar riskLevel={field.riskLevel} riskFlags={field.riskFlags} />
          </div>
        )}

        {/* Parallel Conflict Summary (never auto-pick) */}
        {isConflict && field.conflictVariants && field.conflictVariants.length > 0 && (
          <div className="px-5 py-3 space-y-1.5">
            <div className="text-[12px] font-medium text-[var(--ink-secondary)]">
              冲突事实并列对比（不自动择一）
            </div>
            <div className="space-y-1 text-[12.5px]">
              {field.conflictVariants.map((cv) => (
                <div key={cv.value} className="flex items-baseline gap-2">
                  <span className="font-mono-num font-semibold text-[var(--status-conflict)] shrink-0">
                    {cv.value}
                  </span>
                  <span className="text-[var(--ink-secondary)]">{cv.statement}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Source Evidences */}
        {field.evidences.length === 0 ? (
          <div className="px-5 py-4 space-y-1">
            <div className="text-[13.5px] font-medium text-[var(--ink-primary)]">
              未检索到有效原文证据
            </div>
            <p className="text-[13px] leading-[1.6] text-[var(--ink-secondary)]">
              在已确认来源中未找到「{field.label}」的直接佐证，已标记为待核实。
            </p>
          </div>
        ) : (
          field.evidences.map((ev) => {
            const history = feedbackByEvidence[ev.id] ?? [];
            const latestFeedback = history[history.length - 1];
            const isHighlighted = focusedEvidenceId === ev.id;
            const isRealHttpUrl =
              ev.demoUrl.startsWith('https://') || ev.demoUrl.startsWith('http://');

            return (
              <article
                key={ev.id}
                id={`ev-card-${ev.id}`}
                className={`px-5 py-4 space-y-2 ${
                  isHighlighted ? 'bg-[var(--surface-subtle)]' : 'bg-white'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <EvidenceKindTag kind={ev.evidenceKind} />
                    <EvidenceTierBadge tier={ev.evidenceTier} />
                  </div>
                  <span className="text-[12px] text-[var(--ink-secondary)]">
                    {ev.sourceName}
                  </span>
                </div>

                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-[12.5px] text-[var(--ink-secondary)] shrink-0">
                    {ev.versionLabel}
                  </span>
                  <span className="font-mono-num text-[14px] font-semibold text-[var(--ink-primary)] break-words">
                    {ev.candidateValue}
                  </span>
                </div>

                <blockquote className="border-l border-[var(--border-hairline)] pl-3 py-0.5 text-[14px] leading-[1.65] text-[var(--ink-primary)]">
                  {renderHighlightedExcerpt(ev.excerpt, ev.highlightText, field.agentVerdict)}
                </blockquote>

                <div className="space-y-0.5 font-mono-num text-[12px] text-[var(--ink-secondary)]">
                  {isRealHttpUrl ? (
                    <a
                      href={ev.demoUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="block truncate text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
                    >
                      {ev.demoUrl}
                    </a>
                  ) : (
                    <div className="truncate">{ev.demoUrl}</div>
                  )}
                  <div>
                    发布 {ev.publishedDate || '暂无发布日期'} · 检索 {ev.retrievedDate}
                  </div>
                </div>

                {/* V3 Evidence Quality Feedback */}
                <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)]">
                  {latestFeedback && latestFeedback.quality !== 'revoked' ? (
                    <>
                      <span>
                        证据质量评价：
                        <strong
                          className={
                            latestFeedback.quality === 'valid'
                              ? 'text-[var(--status-update)]'
                              : 'text-[var(--status-conflict)]'
                          }
                        >
                          {latestFeedback.quality === 'valid' ? '有效' : '无效'}
                        </strong>
                      </span>
                      {!readOnly && (
                        <button
                          type="button"
                          onClick={() =>
                            onRevokeQualityFeedback(
                              latestFeedback.id,
                              reviewerName,
                              '审核复核时撤销原证据质量评价。',
                            )
                          }
                          className="underline underline-offset-2 hover:text-[var(--ink-primary)]"
                        >
                          撤销评价
                        </button>
                      )}
                    </>
                  ) : field.latestReviewId ? (
                    <>
                      <span>证据质量反馈（V3）：</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={readOnly}
                          onClick={() =>
                            onSubmitQualityFeedback(ev.id, {
                              quality: 'valid',
                              reviewId: field.latestReviewId!,
                              reviewer: reviewerName,
                              rationale: '人工审核核验该来源原文真实可用。',
                            })
                          }
                          className="px-2 py-0.5 border border-[var(--border-hairline)] rounded-[3px] text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          有效
                        </button>
                        <button
                          type="button"
                          disabled={readOnly}
                          onClick={() =>
                            onSubmitQualityFeedback(ev.id, {
                              quality: 'invalid',
                              reviewId: field.latestReviewId!,
                              reviewer: reviewerName,
                              rationale: '人工审核认定该来源摘录不可用或与事实不符。',
                            })
                          }
                          className="px-2 py-0.5 border border-[var(--border-hairline)] rounded-[3px] text-[var(--status-conflict)] hover:border-[var(--status-conflict)] disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          无效
                        </button>
                      </div>
                    </>
                  ) : (
                    <span>提交该字段人工审核后可评价此证据质量</span>
                  )}
                </div>
              </article>
            );
          })
        )}

        {/* Review Agent Verification */}
        <section aria-label="审核 Agent 复核意见" className="px-5 py-4 space-y-1.5">
          <div className="text-[12.5px] font-medium text-[var(--ink-secondary)]">审核 Agent 复核</div>
          <p className="text-[13.5px] leading-[1.6] text-[var(--ink-primary)]">
            {field.reviewAgentComment}
          </p>
        </section>

        {/* Human Adjudication Area */}
        <section
          id="drawer-adjudication-section"
          aria-label="人工裁决"
          className="px-5 py-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
              {isConflict ? '人工裁决' : '人工审核'}
            </h3>
            <div className="flex items-center gap-3">
              {hasDecision && hasNextPendingField && onNextPendingField && (
                <button
                  type="button"
                  onClick={onNextPendingField}
                  className="text-[12.5px] font-medium text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
                >
                  下一待处理字段
                </button>
              )}
              {hasDecision && !readOnly && (
                <button
                  type="button"
                  onClick={() => handleActionSubmit('reset')}
                  className="text-[12.5px] text-[var(--ink-secondary)] underline underline-offset-2 hover:text-[var(--ink-primary)]"
                >
                  撤销重置
                </button>
              )}
            </div>
          </div>

          {hasDecision && field.decision ? (
            <div className="space-y-1.5 text-[13px]">
              <div className="font-medium text-[var(--ink-primary)]">
                {field.decision.outcome === 'accepted'
                  ? `已接受：${field.decision.chosenValue ?? field.candidateDisplay}`
                  : field.decision.outcome === 'rejected'
                    ? '已退回候选修订'
                    : field.decision.outcome === 'needs_recheck'
                      ? '已提交补检请求'
                      : '已标记待考'}
              </div>
              <p className="text-[var(--ink-secondary)] leading-relaxed">
                依据：{field.decision.rationale}
              </p>
              <p className="font-mono-num text-[12px] text-[var(--ink-secondary)]">
                {field.decision.reviewer} · {field.decision.decidedAt}
              </p>
            </div>
          ) : (
            <>
              {isConflict && (
                <div className="space-y-2" role="radiogroup" aria-label="选择采信事实版本">
                  {groupedConflictOptions.map((option) => {
                    const checked = option.candidateValue === selectedFactValue
                      && option.evidences.some((e) => e.id === selectedEvidenceId);
                    const sourceSummary = option.evidences.map((e) => e.sourceName).join('、');
                    return (
                      <label
                        key={`${option.primaryEvidenceId}:${option.candidateValue}`}
                        title={sourceSummary}
                        className={`block px-3 py-2 rounded-[4px] border text-[13px] cursor-pointer transition-colors ${
                          checked
                            ? 'border-[var(--ink-primary)] bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                            : 'border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2.5">
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              type="radio"
                              disabled={readOnly}
                              name={`conflict-choice-${field.id}`}
                              value={option.primaryEvidenceId}
                              checked={checked}
                              onChange={() => {
                                setSelectedEvidenceId(option.primaryEvidenceId);
                                setSelectedFactValue(option.candidateValue);
                              }}
                              className="w-3.5 h-3.5 accent-[var(--ink-primary)] cursor-pointer shrink-0"
                            />
                            <span className="truncate">
                              {option.firstVersionLabel} ·{' '}
                              <span className="font-mono-num font-semibold">
                                {option.candidateValue}
                              </span>
                            </span>
                          </span>
                          <span className="text-[12px] text-[var(--ink-secondary)] shrink-0">
                            {option.evidences.length > 1
                              ? `${option.evidences.length} 条来源支持`
                              : option.evidences[0].sourceName}
                          </span>
                        </div>
                        {option.statement && <p className="mt-1 text-[12px]">{option.statement}</p>}
                        {option.evidences.length > 1 && (
                          <div className="mt-1 pl-5 text-[11.5px] font-normal text-[var(--ink-secondary)] truncate">
                            来源：{sourceSummary}
                          </div>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}

              {isUpdate && (
                <div className="flex flex-wrap items-baseline gap-2 text-[13px]">
                  <span className="text-[var(--ink-secondary)]">{field.originalValue}</span>
                  <span className="text-[var(--ink-secondary)]">→</span>
                  <span className="font-medium text-[var(--status-update)] break-words">
                    {field.candidateDisplay}
                  </span>
                </div>
              )}

              <div>
                <label
                  htmlFor={`rationale-${field.id}`}
                  className="block text-[12.5px] font-medium text-[var(--ink-secondary)] mb-1.5"
                >
                  {isConflict ? '裁决依据（必填）' : '审核备注（选填）'}
                </label>
                <textarea
                  id={`rationale-${field.id}`}
                  rows={2}
                  disabled={readOnly}
                  value={rationale}
                  onChange={(e) => setRationale(e.target.value)}
                  placeholder={isConflict ? '填写采信或退回理由' : '可选备注'}
                  className="w-full px-3 py-2 text-[13px] rounded-[4px] border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)] focus:border-[var(--ink-primary)] focus:outline-none disabled:bg-[var(--surface-subtle)] resize-none"
                />
              </div>
            </>
          )}
        </section>

        {/* V3 Experience Rules Collapsible Section */}
        <section aria-label="V3 经验规则沉淀" className="px-5 py-3.5 space-y-2.5 text-[12.5px]">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setExpOpen((prev) => !prev)}
              className="font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              {expOpen ? '收起' : '展开'}候选经验规则 ({experiences.length})
            </button>
            {field.latestReviewId && !readOnly && (
              <button
                type="button"
                onClick={() => {
                  setExpOpen(true);
                  setShowExpForm((prev) => !prev);
                }}
                className="text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
              >
                {showExpForm ? '取消提交' : '+ 提交候选规则'}
              </button>
            )}
          </div>

          {expOpen && (
            <div className="space-y-2.5">
              {showExpForm && !readOnly && (
                <form
                  onSubmit={handleProposeExperienceSubmit}
                  className="p-3 border border-[var(--border-hairline)] rounded-[4px] space-y-2"
                >
                  <select
                    aria-label="错误或混淆类型"
                    value={expErrorType}
                    onChange={(e) => setExpErrorType(e.target.value as ExperienceErrorType)}
                    className="w-full h-8 px-2 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[12px]"
                  >
                    {Object.entries(EXPERIENCE_ERROR_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>
                        {lbl}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={expScenario}
                    onChange={(e) => setExpScenario(e.target.value)}
                    placeholder="触发场景描述（必填）"
                    className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white"
                  />
                  <input
                    type="text"
                    value={expRule}
                    onChange={(e) => setExpRule(e.target.value)}
                    placeholder="建议处理规则（必填）"
                    className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white"
                  />
                  <input
                    type="text"
                    value={expKeywords}
                    onChange={(e) => setExpKeywords(e.target.value)}
                    placeholder="检索关键词（逗号分隔，最多 6 个）"
                    className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1 rounded-[4px] bg-primary text-white text-[12px] font-medium"
                  >
                    提交候选经验规则
                  </button>
                </form>
              )}

              <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
                {experiences.map((exp) => (
                  <div key={exp.id} className="py-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--ink-primary)]">
                        {EXPERIENCE_ERROR_LABELS[exp.errorType]} · v{exp.version}
                      </span>
                      <span
                        className={
                          exp.status === 'confirmed'
                            ? 'text-[var(--status-update)] font-medium'
                            : exp.status === 'revoked'
                              ? 'text-[var(--ink-secondary)]'
                              : 'text-[var(--status-verify)] font-medium'
                        }
                      >
                        {exp.status === 'confirmed'
                          ? '已确认'
                          : exp.status === 'revoked'
                            ? '已撤销'
                            : '待确认'}
                      </span>
                    </div>
                    <p className="text-[var(--ink-secondary)] leading-snug">{exp.rule}</p>
                    {!readOnly && exp.status === 'pending' && (
                      <div className="flex items-center gap-3 pt-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            onDecideExperience(exp.id, {
                              outcome: 'confirmed',
                              expectedVersion: exp.version,
                              reviewer: reviewerName,
                              rationale: '评审员确认录入经验规则库。',
                            })
                          }
                          className="text-[var(--status-update)] underline underline-offset-2"
                        >
                          确认生效
                        </button>
                      </div>
                    )}
                    {!readOnly && exp.status === 'confirmed' && (
                      <button
                        type="button"
                        onClick={() =>
                          onDecideExperience(exp.id, {
                            outcome: 'revoked',
                            expectedVersion: exp.version,
                            reviewer: reviewerName,
                            rationale: '撤销已生效规则。',
                          })
                        }
                        className="text-[var(--ink-secondary)] underline underline-offset-2"
                      >
                        撤销已生效规则
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Minimal Flat Bottom Action Bar */}
      <div className="px-5 py-3.5 bg-white border-t border-[var(--border-hairline)] space-y-2 shrink-0">
        {gatedHint && (
          <p className="text-[12px] text-[var(--ink-secondary)] leading-snug">{gatedHint}</p>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={submitting || hasDecision || !canAccept}
            onClick={() => handleActionSubmit('accepted')}
            className="flex-1 h-9 px-3 rounded-[4px] inline-flex items-center justify-center text-[13px] font-medium transition-colors bg-primary text-white hover:opacity-90 disabled:bg-[var(--surface-hover)] disabled:text-[var(--ink-secondary)] disabled:border disabled:border-[var(--border-hairline)] disabled:cursor-not-allowed"
          >
            接受
          </button>

          <button
            type="button"
            disabled={submitting || hasDecision || !canReject}
            onClick={() => handleActionSubmit('rejected')}
            className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] text-[13px] font-medium hover:border-[var(--status-conflict)] hover:text-[var(--status-conflict)] disabled:bg-[var(--surface-subtle)] disabled:text-[var(--ink-secondary)] disabled:cursor-not-allowed transition-colors"
          >
            退回
          </button>

          <button
            type="button"
            disabled={submitting || readOnly || hasDecision}
            onClick={() => handleActionSubmit('deferred')}
            className="h-9 px-3 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] text-[13px] font-medium disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
          >
            待考
          </button>

          <button
            type="button"
            disabled={submitting || readOnly || hasDecision}
            onClick={() => handleActionSubmit('needs_recheck')}
            className="h-9 px-3 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] text-[13px] font-medium disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
          >
            补检
          </button>
        </div>
      </div>
    </aside>
  );
};
