import React, { useEffect, useMemo, useState } from 'react';
import { ChevronRight, PanelLeftOpen } from 'lucide-react';
import {
  EvidenceTierBadge,
  HumanStatusLabel,
  RISK_FLAG_LABELS,
  RiskRedlineBar,
  VerdictTag,
} from './StatusPill';
import { WorkspaceStatusStrip } from './WorkspaceStatusStrip';
import { ReviewAssistantPanel } from './ReviewAssistantPanel';
import { EvidenceVersionComparison } from './EvidenceVersionComparison';
import { V6_LABEL } from '../types/v6';
import {
  CandidateRevisionPayload,
  EntryField,
  FieldFilterKey,
  MockEncyclopediaEntry,
} from '../types/verification';

interface FieldComparisonPanelProps {
  entry: MockEncyclopediaEntry;
  selectedFieldId: string;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  checkedUnchangedIds: string[];
  reverifyBanner: string | null;
  actionError: string | null;
  readOnly: boolean;
  canRunPaidVerify: boolean;
  reviewerName: string;
  onExpandLeft: () => void;
  onToggleRight: () => void;
  onSelectField: (fieldId: string) => void;
  onFocusEvidence: (evidenceId: string) => void;
  onToggleUnchangedCheck: (fieldId: string) => void;
  onToggleSelectAllUnchanged: () => void;
  onBatchConfirmUnchanged: () => void;
  showModelUsage?: boolean;
  onReverifyEntry: () => void;
  onSubmitCandidateRevision: (fieldId: string, payload: CandidateRevisionPayload) => Promise<boolean>;
  onRefreshAll: () => void;
  timelineOpen: boolean;
  onToggleTimeline?: () => void;
  onAssistantRecheck: (entryId: string, jobId: string) => Promise<void>;
}

const ATOMIC_KIND_LABELS: Record<string, string> = {
  identity: '身份识别',
  birth: '出生记录',
  location: '现居/地点',
  kinship: '亲缘关系',
  event: '历史事件',
  sex: '性别',
  other: '其他属性',
};

function isFieldResolved(field: EntryField): boolean {
  return (
    field.reviewStatus === 'accepted' ||
    field.reviewStatus === 'rejected' ||
    field.reviewStatus === 'deferred'
  );
}

export const FieldComparisonPanel: React.FC<FieldComparisonPanelProps> = ({
  entry,
  selectedFieldId,
  leftCollapsed,
  rightCollapsed,
  checkedUnchangedIds,
  reverifyBanner,
  actionError,
  readOnly,
  canRunPaidVerify,
  reviewerName,
  onExpandLeft,
  onToggleRight,
  onSelectField,
  onFocusEvidence,
  onToggleUnchangedCheck,
  onToggleSelectAllUnchanged,
  onBatchConfirmUnchanged,
  showModelUsage = false,
  onReverifyEntry,
  onSubmitCandidateRevision,
  onRefreshAll,
  timelineOpen,
  onToggleTimeline,
  onAssistantRecheck,
}) => {
  const [historyOpen, setHistoryOpen] = useState(true);
  const [expandedRunNumbers, setExpandedRunNumbers] = useState<number[]>([]);
  const [fieldFilter, setFieldFilter] = useState<FieldFilterKey>('all');

  const [editingCandidate, setEditingCandidate] = useState(false);
  const [draftStatement, setDraftStatement] = useState('');
  const [draftRationale, setDraftRationale] = useState('');
  const [submittingRevision, setSubmittingRevision] = useState(false);

  const selectedField = useMemo(
    () => entry.fields.find((f) => f.id === selectedFieldId) ?? entry.fields[0] ?? null,
    [entry.fields, selectedFieldId],
  );

  useEffect(() => {
    setExpandedRunNumbers([]);
    setFieldFilter('all');
  }, [entry.id]);

  useEffect(() => {
    setEditingCandidate(false);
    setDraftStatement(
      selectedField?.candidateDiff?.revised ??
        selectedField?.candidateStatement ??
        selectedField?.candidateDisplay ??
        '',
    );
    setDraftRationale('');
  }, [selectedField?.id, selectedField?.candidateStatement, selectedField?.candidateDiff?.revised]);

  const eligibleUnchangedFields = entry.fields.filter(
    (f) => f.agentVerdict === 'unchanged' && f.reviewStatus === 'pending_confirm',
  );
  const checkedEligibleCount = eligibleUnchangedFields.filter((f) =>
    checkedUnchangedIds.includes(f.id),
  ).length;
  const allUnchangedSelected =
    eligibleUnchangedFields.length > 0 && checkedEligibleCount === eligibleUnchangedFields.length;

  const conflictCount = entry.fields.filter((f) => f.agentVerdict === 'conflict').length;
  const updateCount = entry.fields.filter((f) => f.agentVerdict === 'update').length;
  const insufficientCount = entry.fields.filter((f) => f.agentVerdict === 'insufficient').length;
  const resolvedCount = entry.fields.filter(isFieldResolved).length;
  const unresolvedCount = entry.fields.length - resolvedCount;
  const latestRun = entry.runs[0];

  const showFieldFilterBar = entry.fields.length > 5;

  const visibleFields = useMemo(() => {
    if (!showFieldFilterBar || fieldFilter === 'all') return entry.fields;
    if (fieldFilter === 'unresolved') {
      return entry.fields.filter((f) => !isFieldResolved(f));
    }
    return entry.fields.filter((f) => f.agentVerdict === fieldFilter);
  }, [entry.fields, fieldFilter, showFieldFilterBar]);

  const showDetailSection = Boolean(
    selectedField &&
      (editingCandidate ||
        selectedField.riskLevel === 'mandatory_human_review' ||
        (selectedField.riskFlags && selectedField.riskFlags.length > 0) ||
        selectedField.candidateStatement ||
        selectedField.candidateDiff ||
        selectedField.candidateGroundingCheck ||
        (selectedField.atomicFacts && selectedField.atomicFacts.length > 0)),
  );

  const toggleRunDetail = (runNumber: number) => {
    setExpandedRunNumbers((prev) =>
      prev.includes(runNumber) ? prev.filter((n) => n !== runNumber) : [...prev, runNumber],
    );
  };

  const scrollToHistory = () => {
    setHistoryOpen(true);
    const el = document.getElementById('verification-history-section');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleCandidateAction = async (action: CandidateRevisionPayload['action']) => {
    if (!selectedField || readOnly) return;
    setSubmittingRevision(true);
    try {
      const saved = await onSubmitCandidateRevision(selectedField.id, {
        revisedStatement: draftStatement.trim() || selectedField.candidateDisplay,
        reviewer: reviewerName,
        rationale:
          draftRationale.trim() ||
          (action === 'save_edit'
            ? '保存人工修订候选陈述。'
            : action === 'request_recheck'
              ? '候选文案存疑，请求补检核实。'
              : '退回候选修订陈述，保留原始表述。'),
        action,
      });
      if (saved) setEditingCandidate(false);
    } finally {
      setSubmittingRevision(false);
    }
  };

  return (
    <section
      aria-label="字段比对工作区"
      className="flex-1 min-w-0 h-full bg-white flex flex-col overflow-hidden"
    >
      {/* Minimal 48px Top Toolbar */}
      <header className="h-12 px-6 2xl:px-10 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3 shrink-0 bg-white">
        <div className="flex items-center gap-2.5 min-w-0">
          {leftCollapsed && (
            <button
              type="button"
              onClick={onExpandLeft}
              aria-label="展开条目列表"
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[4px] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition-colors whitespace-nowrap shrink-0"
            >
              <PanelLeftOpen className="w-4 h-4" strokeWidth={1.75} />
              <span>条目列表</span>
            </button>
          )}
          <nav
            aria-label="面包屑"
            className="flex items-center gap-1.5 text-[13px] text-[var(--ink-secondary)] min-w-0 truncate"
          >
            <span className="whitespace-nowrap">批次 {entry.batchId}</span>
            <span className="text-[var(--border-hairline)]">/</span>
            <span className="text-[var(--ink-primary)] font-medium whitespace-nowrap truncate">
              {entry.name}
            </span>
          </nav>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onToggleTimeline && (
            <button type="button" aria-pressed={timelineOpen} title={V6_LABEL} onClick={onToggleTimeline}
              className="px-2.5 py-1.5 rounded-[4px] text-[13px] hover:bg-[var(--surface-hover)]">
              生平时间轴
            </button>
          )}
          <button
            type="button"
            disabled={!canRunPaidVerify}
            title={
              canRunPaidVerify
                ? '对该条目触发一次单条重新核验'
                : '演示浏览或只读状态已禁用重新核验触发'
            }
            onClick={onReverifyEntry}
            className="px-2.5 py-1.5 rounded-[4px] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
          >
            重新核验
          </button>

          <button
            type="button"
            onClick={scrollToHistory}
            className="px-2.5 py-1.5 rounded-[4px] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition-colors whitespace-nowrap tabular-nums"
          >
            核验历史 · {entry.runs.length}
          </button>

          <span className="h-4 w-px bg-[var(--border-hairline)] mx-1" aria-hidden="true" />

          <button
            type="button"
            onClick={onToggleRight}
            aria-expanded={!rightCollapsed}
            aria-label={rightCollapsed ? '展开证据抽屉' : '收起证据抽屉'}
            className={`px-2.5 py-1 rounded-[4px] text-[13px] font-medium transition-colors whitespace-nowrap ${
              rightCollapsed
                ? 'border border-[var(--ink-primary)] bg-white text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)]'
                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            {rightCollapsed ? '展开证据' : '收起证据'}
          </button>
        </div>
      </header>

      <WorkspaceStatusStrip onRefreshAfterModeChange={onRefreshAll} />

      {/* Pure-White Scrollable Canvas */}
      <div className="flex-1 overflow-y-auto px-6 2xl:px-10 py-6">
        <div
          className={`mx-auto transition-[max-width] duration-200 ${
            rightCollapsed ? 'max-w-[1160px]' : 'max-w-[940px]'
          }`}
        >
          {actionError && (
            <div
              role="alert"
              className="mb-4 pb-3 border-b border-[var(--border-hairline)] text-[13px] text-[var(--status-conflict)]"
            >
              {actionError}
            </div>
          )}

          {reverifyBanner && (
            <div
              role="status"
              className="mb-5 pb-3 border-b border-[var(--border-hairline)] text-[13px] text-[var(--ink-secondary)]"
            >
              {reverifyBanner}
            </div>
          )}

          {/* Minimal Entry Header */}
          <div className="pb-6">
            <div className="flex flex-wrap items-baseline gap-3">
              <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)] leading-[1.25]">
                {entry.name}
              </h1>
              <span className="text-[12.5px] text-[var(--ink-secondary)] whitespace-nowrap">
                <span className="font-mono-num">{entry.code}</span>
                {entry.isDemo ? ' · 虚构演示' : ' · 机构样本'}
                {entry.sourceRowIndex ? ` · 原表第 ${entry.sourceRowIndex} 行` : ''}
              </span>
            </div>
            <p className="mt-2 text-[13px] text-[var(--ink-secondary)]">
              {entry.entityType} · 最近核验{' '}
              <span className="font-mono-num">
                {latestRun ? `${latestRun.timestamp}（第 ${latestRun.runNumber} 次）` : '暂无'}
              </span>{' '}
              · 审核人 {entry.reviewer}
            </p>
          </div>

          {/* Minimal Horizontal-Hairline Field Comparison Table */}
          <section aria-label="字段逐项比对">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <div className="flex items-baseline gap-2.5">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">字段比对</h2>
                <span className="font-mono-num text-[12.5px] text-[var(--ink-secondary)]">
                  {resolvedCount}/{entry.fields.length} 已处理
                </span>
              </div>

              <div className="flex items-center gap-2.5">
                {eligibleUnchangedFields.length > 1 && (
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={onToggleSelectAllUnchanged}
                    className="text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    {allUnchangedSelected ? '取消全选' : '全选无变化'}
                  </button>
                )}

                <button
                  type="button"
                  disabled={readOnly || checkedEligibleCount === 0}
                  title={readOnly ? '只读身份不可批量确认' : undefined}
                  onClick={onBatchConfirmUnchanged}
                  className="px-3 py-1.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] disabled:text-[var(--ink-secondary)] disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                >
                  批量确认无变化字段（{checkedEligibleCount}）
                </button>
              </div>
            </div>

            {showFieldFilterBar && (
              <div aria-label="字段状态筛选" className="flex flex-wrap items-center gap-1.5 mb-3">
                {[
                  { key: 'all' as FieldFilterKey, label: `全部 (${entry.fields.length})` },
                  { key: 'conflict' as FieldFilterKey, label: `冲突 (${conflictCount})` },
                  { key: 'update' as FieldFilterKey, label: `更新 (${updateCount})` },
                  { key: 'insufficient' as FieldFilterKey, label: `待核实 (${insufficientCount})` },
                  { key: 'unresolved' as FieldFilterKey, label: `未处理 (${unresolvedCount})` },
                ].map((tab) => {
                  const active = fieldFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setFieldFilter(tab.key)}
                      className={`px-2 py-1 rounded-[4px] text-[12px] whitespace-nowrap transition-colors ${
                        active
                          ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="w-full border-b border-[var(--border-hairline)]">
              <table className="w-full table-fixed border-collapse text-left bg-white">
                <colgroup>
                  <col className="w-[15%]" />
                  <col className="w-[19%]" />
                  <col className="w-[31%]" />
                  <col className="w-[16%]" />
                  <col className="w-[19%]" />
                </colgroup>
                <thead className="sticky top-0 z-10 bg-white">
                  <tr className="border-y border-[var(--border-hairline)] bg-white h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                    <th className="py-2 px-3 font-medium whitespace-nowrap">字段</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">原始值</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">候选事实</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">Agent 判断</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">人工审核</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] text-[14px]">
                  {visibleFields.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="py-8 text-center text-[13px] text-[var(--ink-secondary)]"
                      >
                        当前筛选条件下无字段
                      </td>
                    </tr>
                  ) : (
                    visibleFields.map((field) => {
                      const isSelected = field.id === selectedFieldId;
                      const isConflict = field.agentVerdict === 'conflict';
                      const isUnchangedEligible =
                        field.agentVerdict === 'unchanged' &&
                        field.reviewStatus === 'pending_confirm';
                      const isChecked = checkedUnchangedIds.includes(field.id);
                      const distinctConflictCount = new Set(
                        field.evidences.map((e) => e.candidateValue),
                      ).size;

                      return (
                        <tr
                          key={field.id}
                          data-field-row={field.id}
                          tabIndex={0}
                          aria-selected={isSelected}
                          onClick={() => onSelectField(field.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onSelectField(field.id);
                            }
                          }}
                          className={`cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-[var(--surface-selected)]'
                              : 'hover:bg-[var(--surface-subtle)]'
                          }`}
                        >
                          {/* 字段 + 必复核标识 */}
                          <td className="py-3.5 px-3 font-medium text-[var(--ink-primary)] leading-snug break-words align-middle">
                            <div>{field.label}</div>
                            {field.riskLevel === 'mandatory_human_review' && (
                              <div className="mt-0.5 text-[11px] font-medium text-[var(--status-conflict)]">
                                必复核
                              </div>
                            )}
                          </td>

                          {/* 原始值 */}
                          <td
                            className={`py-3.5 px-3 align-middle ${
                              field.originalValue === '未记录' || field.originalValue === '待补充'
                                ? 'text-[var(--ink-secondary)] whitespace-nowrap'
                                : /^\d{4}-\d{2}-\d{2}$/.test(field.originalValue)
                                  ? 'font-mono-num text-[13px] text-[var(--ink-primary)] whitespace-nowrap'
                                  : 'text-[var(--ink-primary)] leading-snug break-words'
                            }`}
                          >
                            {field.originalValue}
                          </td>

                          {/* 候选事实 */}
                          <td className="py-3.5 px-3 align-middle">
                            {isConflict && field.evidences.length >= 2 ? (
                              field.decision?.outcome === 'accepted' && field.decision.chosenValue ? (
                                <div className="leading-snug break-words">
                                  <span
                                    className={
                                      /^\d{4}-\d{2}-\d{2}$/.test(field.decision.chosenValue)
                                        ? 'font-mono-num text-[13px] font-medium text-[var(--ink-primary)]'
                                        : 'text-[13.5px] font-medium text-[var(--ink-primary)]'
                                    }
                                  >
                                    {field.decision.chosenValue}
                                  </span>
                                  <span className="ml-1.5 text-[12px] text-[var(--ink-secondary)] whitespace-nowrap">
                                    已采信
                                  </span>
                                </div>
                              ) : (
                                <span className="text-[13.5px] font-medium text-[var(--ink-primary)] whitespace-nowrap">
                                  {distinctConflictCount} 个冲突版本
                                  {field.evidences.length !== distinctConflictCount && (
                                    <span className="font-normal text-[12px] text-[var(--ink-secondary)]">
                                      {' '}
                                      · {field.evidences.length} 条证据
                                    </span>
                                  )}
                                </span>
                              )
                            ) : field.agentVerdict === 'insufficient' ? (
                              <span className="text-[var(--ink-secondary)] whitespace-nowrap">
                                {field.candidateDisplay}
                              </span>
                            ) : (
                              <span
                                className={
                                  /^\d{4}-\d{2}-\d{2}$/.test(field.candidateDisplay)
                                    ? 'font-mono-num text-[13px] text-[var(--ink-primary)] whitespace-nowrap'
                                    : 'text-[var(--ink-primary)] font-medium leading-snug break-words'
                                }
                              >
                                {field.candidateDisplay}
                                {field.agentVerdict === 'update' && field.evidences.length > 1 && (
                                  <span className="font-normal text-[12px] text-[var(--ink-secondary)] whitespace-nowrap">
                                    {' '}
                                    · {field.evidences.length} 条证据
                                  </span>
                                )}
                              </span>
                            )}
                          </td>

                          {/* Agent 判断 + 四维证据层级 */}
                          <td className="py-3.5 px-3 whitespace-nowrap align-middle">
                            <div className="flex flex-col items-start gap-1">
                              <VerdictTag verdict={field.agentVerdict} />
                              <EvidenceTierBadge tier={field.evidenceTier} />
                            </div>
                          </td>

                          {/* 人工审核 */}
                          <td className="py-3.5 px-3 whitespace-nowrap align-middle">
                            {isUnchangedEligible ? (
                              <label
                                onClick={(e) => e.stopPropagation()}
                                className={`inline-flex items-center gap-1.5 text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] whitespace-nowrap ${
                                  readOnly ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  disabled={readOnly}
                                  checked={isChecked}
                                  onChange={() => onToggleUnchangedCheck(field.id)}
                                  className="w-3.5 h-3.5 rounded-[3px] border-[var(--border-hairline)] accent-[var(--ink-primary)]"
                                />
                                <span>可批量确认</span>
                              </label>
                            ) : (
                              <HumanStatusLabel status={field.reviewStatus} />
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Selected Field Statement Diff, Candidate Revision & Atomic Facts (V4 Domain View) */}
          {showDetailSection && selectedField && (
            <section
              aria-label="陈述对比与原子事实"
              className="mt-7 pt-5 border-t border-[var(--border-hairline)] space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    {selectedField.label} · 领域事实与陈述对比
                  </h2>
                  <EvidenceTierBadge tier={selectedField.evidenceTier} />
                  {selectedField.candidateGroundingCheck && (
                    <span
                      className={`text-[12px] font-medium ${
                        selectedField.candidateGroundingCheck.passed
                          ? 'text-[var(--status-update)]'
                          : 'text-[var(--status-conflict)]'
                      }`}
                    >
                      {selectedField.candidateGroundingCheck.passed
                        ? '接地校验通过'
                        : '发现未佐证片段'}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3 text-[12.5px]">
                  {(selectedField.candidateStatement || selectedField.candidateDiff) && (
                    <button
                      type="button"
                      disabled={readOnly}
                      title={readOnly ? '只读身份不可修订候选文案' : undefined}
                      onClick={() => setEditingCandidate((prev) => !prev)}
                      className="text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75 disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      {editingCandidate ? '收起文案修订' : '内联修订候选文案'}
                    </button>
                  )}
                </div>
              </div>

              <RiskRedlineBar
                riskLevel={selectedField.riskLevel}
                riskFlags={selectedField.riskFlags}
              />

              {/* Candidate Diff View */}
              {(selectedField.candidateDiff || selectedField.candidateStatement) && (
                <div className="border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)] text-[13px]">
                  <div className="py-2.5 grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-4">
                    <span className="md:col-span-2 text-[12.5px] font-medium text-[var(--ink-secondary)]">
                      原始陈述
                    </span>
                    <span className="md:col-span-10 text-[var(--ink-secondary)] leading-relaxed break-words">
                      {selectedField.candidateDiff?.original ?? selectedField.originalValue}
                    </span>
                  </div>

                  <div className="py-2.5 grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-4">
                    <span className="md:col-span-2 text-[12.5px] font-medium text-[var(--ink-primary)]">
                      候选修订新文
                    </span>
                    <div className="md:col-span-10 space-y-1.5">
                      <div className="text-[var(--ink-primary)] leading-relaxed break-words font-medium">
                        {selectedField.candidateDiff?.revised ?? selectedField.candidateStatement}
                      </div>

                      {selectedField.candidateDiff &&
                        selectedField.candidateDiff.changes.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 text-[12px]">
                            {selectedField.candidateDiff.changes.map((chg, idx) => (
                              <span key={idx} className="text-[var(--ink-secondary)]">
                                变更片段：
                                {chg.from && (
                                  <span className="line-through text-[var(--ink-secondary)] mr-1.5">
                                    {chg.from}
                                  </span>
                                )}
                                {chg.to && (
                                  <span className="text-[var(--status-update)] font-medium">
                                    → {chg.to}
                                  </span>
                                )}
                              </span>
                            ))}
                          </div>
                        )}

                      {selectedField.candidateGroundingCheck &&
                        !selectedField.candidateGroundingCheck.passed &&
                        selectedField.candidateGroundingCheck.unsupportedClauses.length > 0 && (
                          <div className="text-[12px] text-[var(--status-conflict)]">
                            未佐证片段：
                            {selectedField.candidateGroundingCheck.unsupportedClauses.join('；')}
                          </div>
                        )}
                    </div>
                  </div>
                </div>
              )}

              {/* Inline Candidate Statement Revision Editor */}
              {editingCandidate && !readOnly && (
                <div className="p-3.5 border border-[var(--border-hairline)] rounded-[4px] space-y-2.5 text-[13px]">
                  <div className="space-y-1">
                    <label
                      htmlFor={`cand-edit-${selectedField.id}`}
                      className="block text-[12px] font-medium text-[var(--ink-secondary)]"
                    >
                      编辑候选百科文案
                    </label>
                    <textarea
                      id={`cand-edit-${selectedField.id}`}
                      rows={2}
                      value={draftStatement}
                      onChange={(e) => setDraftStatement(e.target.value)}
                      className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none resize-none"
                    />
                  </div>
                  <input
                    type="text"
                    value={draftRationale}
                    onChange={(e) => setDraftRationale(e.target.value)}
                    placeholder="填写修改或退回/补检说明（可选）"
                    className="w-full h-8 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={submittingRevision}
                      onClick={() => handleCandidateAction('save_edit')}
                      className="px-3 py-1.5 rounded-[4px] bg-primary text-white text-[12.5px] font-medium hover:opacity-90 disabled:opacity-50"
                    >
                      保存修订草稿
                    </button>
                    <button
                      type="button"
                      disabled={submittingRevision}
                      onClick={() => handleCandidateAction('request_recheck')}
                      className="px-3 py-1.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)]"
                    >
                      请求补检
                    </button>
                    <button
                      type="button"
                      disabled={submittingRevision}
                      onClick={() => handleCandidateAction('reject_candidate')}
                      className="px-3 py-1.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] text-[var(--status-conflict)] hover:border-[var(--status-conflict)]"
                    >
                      退回候选文案
                    </button>
                  </div>
                </div>
              )}

              {/* Atomic Facts List */}
              {selectedField.atomicFacts && selectedField.atomicFacts.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                    拆解原子事实 ({selectedField.atomicFacts.length})
                  </div>
                  <div className="border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                    {selectedField.atomicFacts.map((af) => (
                      <div
                        key={af.id}
                        className="py-2 flex flex-wrap items-center justify-between gap-2 text-[12.5px]"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[11.5px] font-medium text-[var(--ink-secondary)]">
                              [{ATOMIC_KIND_LABELS[af.kind] ?? af.kind}]
                            </span>
                            <span className="text-[var(--ink-primary)] font-medium break-words">
                              {af.original}
                            </span>
                            {af.factDate && (
                              <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                                {af.factDate}
                              </span>
                            )}
                          </div>
                          {af.riskFlags.length > 0 && (
                            <div className="text-[11.5px] text-[var(--status-conflict)]">
                              风险标记：
                              {af.riskFlags.map((rf) => RISK_FLAG_LABELS[rf] ?? rf).join('、')}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          <EvidenceTierBadge tier={af.evidenceTier} />
                          <VerdictTag verdict={af.changeStatus} />
                          {af.evidenceIds.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => onFocusEvidence(af.evidenceIds[0])}
                              className="text-[12px] text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75 whitespace-nowrap"
                            >
                              关联 {af.evidenceIds.length} 条证据
                            </button>
                          ) : (
                            <span className="text-[12px] text-[var(--ink-secondary)]">
                              {af.missingReason ?? '暂无关联证据'}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {selectedField && (
            <ReviewAssistantPanel key={`${selectedField.id}:${entry.latestRunId}`} runId={entry.latestRunId}
              fieldKey={selectedField.key ?? selectedField.id} readOnly={readOnly}
              onApply={(statement) => {
                setDraftStatement(statement);
                setDraftRationale('');
                setEditingCandidate(true);
                requestAnimationFrame(() => document.getElementById(`cand-edit-${selectedField.id}`)?.focus());
              }}
              onRecheck={(jobId) => onAssistantRecheck(entry.id, jobId)}
            />
          )}
          {selectedField && latestRun?.fieldEvidence && entry.runs[1]?.fieldEvidence && (
            <EvidenceVersionComparison key={selectedField.id} current={latestRun} previous={entry.runs[1]}
              fieldKey={selectedField.key ?? selectedField.id} />
          )}

          {/* Compact Verification History (D-002) */}
          <section
            id="verification-history-section"
            aria-label="核验记录"
            className="mt-8 pt-5 border-t border-[var(--border-hairline)]"
          >
            <button
              type="button"
              onClick={() => setHistoryOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] transition-colors mb-2"
            >
              <span>核验记录 ({entry.runs.length})</span>
            </button>

            {historyOpen && (
              <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
                {entry.runs.map((run) => {
                  const isOpen = expandedRunNumbers.includes(run.runNumber);
                  const errEntries = Object.entries(run.sourceErrors ?? {});
                  return (
                    <div key={run.runNumber} className="bg-white">
                      <button
                        type="button"
                        onClick={() => toggleRunDetail(run.runNumber)}
                        className="w-full h-9 flex items-center gap-2.5 px-1 text-left text-[13px] hover:bg-[var(--surface-subtle)] transition-colors"
                      >
                        <ChevronRight
                          className={`w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 transition-transform ${
                            isOpen ? 'rotate-90' : ''
                          }`}
                        />
                        <span className="font-mono-num font-medium text-[var(--ink-primary)] shrink-0">
                          第 {run.runNumber} 次核验
                        </span>
                        <span className="font-mono-num text-[12px] text-[var(--ink-secondary)] shrink-0">
                          {run.timestamp}
                        </span>
                        <span className="text-[var(--ink-secondary)] truncate">{run.summary}</span>
                      </button>

                      {isOpen && (
                        <div className="pl-7 pr-2 pb-2.5 space-y-1 text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                          <div>{run.details}</div>
                          <div className="font-mono-num text-[11.5px]">
                            {run.agentNote}
                            {showModelUsage && run.modelTokens !== null && run.modelTokens !== undefined
                              ? ` · Token: ${run.modelTokens}`
                              : ''}
                            {run.elapsedSeconds !== null && run.elapsedSeconds !== undefined
                              ? ` · 耗时: ${run.elapsedSeconds}s`
                              : ''}
                          </div>
                          {errEntries.length > 0 && (
                            <div className="text-[12px] text-[var(--status-conflict)]">
                              来源异常：{errEntries.map(([k, v]) => `${k}: ${v}`).join('；')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  );
};
