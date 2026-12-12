import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { EntrySidebar } from '../components/EntrySidebar';
import { EntityTimeline } from '../components/EntityTimeline';
import { EvidenceDrawer } from '../components/EvidenceDrawer';
import { FieldComparisonPanel } from '../components/FieldComparisonPanel';
import { ResearchConflictsView } from '../components/ResearchConflictsView';
import { AdminShell } from '../components/admin/AdminShell';
import { WorkspaceStatusStrip } from '../components/WorkspaceStatusStrip';
import { getEntryPrimaryStatus, isEntryConfirmed } from '../mocks/mockEntries';
import { workbenchRepository } from '../services';
import { researchApi } from '../services/researchApi';
import {
  canTriggerPaidVerification,
  canWriteReviewActions,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  BatchSummary,
  CandidateRevisionPayload,
  DecisionSubmitPayload,
  EntryField,
  EntryFilterKey,
  ExperienceDecisionPayload,
  ExperienceProposePayload,
  ExperienceRecord,
  MockEncyclopediaEntry,
  NavigateOptions,
  QualityFeedbackEvent,
  QualityFeedbackSubmitPayload,
  WorkbenchRoute,
} from '../types/verification';

interface ReviewWorkbenchPageProps {
  batchId?: string;
  initialEntryId?: string;
  initialConflictId?: string;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

function getDefaultFieldId(entry: MockEncyclopediaEntry): string {
  return (
    entry.fields.find((f) => f.agentVerdict === 'conflict')?.id ??
    entry.fields.find((f) => f.agentVerdict === 'update')?.id ??
    entry.fields.find((f) => f.agentVerdict === 'insufficient')?.id ??
    entry.fields[0]?.id ??
    ''
  );
}

function getEligibleUnchangedIds(entry: MockEncyclopediaEntry): string[] {
  return entry.fields
    .filter((f) => f.agentVerdict === 'unchanged' && f.reviewStatus === 'pending_confirm' && !f.riskFlags?.length)
    .map((f) => f.id);
}

function isFieldResolved(field: EntryField): boolean {
  return (
    field.reviewStatus === 'accepted' ||
    field.reviewStatus === 'rejected' ||
    field.reviewStatus === 'deferred'
  );
}

function priority(field: EntryField): number {
  if (field.reviewStatus === 'accepted' || field.reviewStatus === 'rejected') return 5;
  if (field.riskLevel === 'mandatory_human_review' || field.riskFlags?.length) return 0;
  if (field.agentVerdict === 'conflict') return 1;
  if (field.agentVerdict === 'update' && field.reviewStatus !== 'deferred') return 2;
  if (field.agentVerdict === 'insufficient' || field.reviewStatus === 'deferred' ||
      field.reviewStatus === 'needs_recheck') return 3;
  return 4;
}

function entryPriority(entry: MockEncyclopediaEntry) {
  return Math.min(5, ...entry.fields.map(priority));
}

export const ReviewWorkbenchPage: React.FC<ReviewWorkbenchPageProps> = ({
  initialEntryId,
  batchId,
  initialConflictId,
  onNavigate,
}) => {
  const session = useSessionStore();
  const [reviewMode, setReviewMode] = useState<'active_conflicts' | 'batches'>(() =>
    initialEntryId || batchId ? 'batches' : 'active_conflicts',
  );
  const [activeConflictCount, setActiveConflictCount] = useState<number>(0);

  const [batch, setBatch] = useState<BatchSummary | null>(null);
  const [entries, setEntries] = useState<MockEncyclopediaEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedEntryId, setSelectedEntryId] = useState<string>('');
  const [selectedFieldId, setSelectedFieldId] = useState<string>('');
  const [focusedEvidenceId, setFocusedEvidenceId] = useState<string | null>(null);

  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(false);
  const [rightCollapsed, setRightCollapsed] = useState<boolean>(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [priorityMode, setPriorityMode] = useState(false);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeFilter, setActiveFilter] = useState<EntryFilterKey>('all');

  const [checkedUnchangedIds, setCheckedUnchangedIds] = useState<string[]>([]);
  const [reverifyBanner, setReverifyBanner] = useState<{ entryId: string; text: string } | null>(null);

  const [feedbackByEvidence, setFeedbackByEvidence] = useState<
    Record<string, QualityFeedbackEvent[]>
  >({});
  const [experiences, setExperiences] = useState<ExperienceRecord[]>([]);

  const readOnly = !canWriteReviewActions(
    session.auth.user,
    session.dataMode,
    session.datasetScope,
  );
  const canRunPaidVerify = canTriggerPaidVerification(session.auth.user, session.dataMode);
  const reviewerName = session.auth.user?.display_name ?? '评审员';

  useEffect(() => {
    if (initialEntryId || batchId) {
      setReviewMode('batches');
    }
  }, [initialEntryId, batchId]);

  useEffect(() => {
    if (initialConflictId) {
      setReviewMode('active_conflicts');
    }
  }, [initialConflictId]);

  useEffect(() => {
    if (!session.auth.user) return;
    researchApi
      .listResearchConflicts('pending')
      .then((list) => setActiveConflictCount(list.length))
      .catch(() => {});
  }, [session.auth.user]);

  const loadWorkspaceData = useCallback(async () => {
    if (session.dataMode === 'api' && !session.auth.user) {
      setBatch(null);
      setEntries([]);
      setLoadError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    try {
      const [loadedBatch, loadedEntries, loadedExperiences] = await Promise.all([
        workbenchRepository.getBatchSummary(session.datasetScope, batchId),
        workbenchRepository.listEntries(session.datasetScope, batchId),
        readOnly ? [] : workbenchRepository.listExperiences().catch(() => []),
      ]);
      setBatch(loadedBatch);
      setEntries(loadedEntries);
      setExperiences(loadedExperiences);

      const preferred =
        (initialEntryId && loadedEntries.find((e) => e.id === initialEntryId)) ?? loadedEntries[0];
      if (preferred) {
        setSelectedEntryId(preferred.id);
        setSelectedFieldId(getDefaultFieldId(preferred));
        setCheckedUnchangedIds(getEligibleUnchangedIds(preferred));
      } else {
        setSelectedEntryId('');
        setSelectedFieldId('');
        setCheckedUnchangedIds([]);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载审核工作台数据失败。';
      setLoadError(msg);
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [initialEntryId, batchId, session.dataMode, session.datasetScope, session.auth.user, readOnly]);

  useEffect(() => {
    loadWorkspaceData();
  }, [loadWorkspaceData]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = entries.filter((entry) => {
      const matchesQuery =
        !q || entry.name.toLowerCase().includes(q) || entry.code.toLowerCase().includes(q);
      if (!matchesQuery) return false;
      if (activeFilter === 'all') return true;
      return getEntryPrimaryStatus(entry) === activeFilter;
    });
    return priorityMode ? filtered.sort((a, b) => entryPriority(a) - entryPriority(b)) : filtered;
  }, [entries, searchQuery, activeFilter, priorityMode]);

  const pendingRisk = useMemo(() => {
    const fields = entries.flatMap((entry) => entry.fields.map((field) => ({ entry, field })));
    const open = fields.filter(({ field }) => priority(field) < 5);
    return {
      redlines: open.filter(({ field }) => priority(field) === 0).length,
      conflicts: open.filter(({ field }) => field.agentVerdict === 'conflict').length,
      queue: open.filter(({ field }) => priority(field) <= 1)
        .sort((a, b) => priority(a.field) - priority(b.field)),
    };
  }, [entries]);

  const currentEntry = useMemo(
    () => entries.find((e) => e.id === selectedEntryId) ?? entries[0] ?? null,
    [entries, selectedEntryId],
  );

  const currentField = useMemo(() => {
    if (!currentEntry) return null;
    return currentEntry.fields.find((f) => f.id === selectedFieldId) ?? currentEntry.fields[0] ?? null;
  }, [currentEntry, selectedFieldId]);

  useEffect(() => {
    if (!currentEntry?.latestRunId || !currentField || currentField.evidences.length === 0) {
      return;
    }
    const runId = currentEntry.latestRunId;
    const fieldKey = currentField.key ?? currentField.id;
    let cancelled = false;
    Promise.all(
      currentField.evidences.map(async (ev) => ({
        evidenceId: ev.id,
        events: await workbenchRepository
          .listEvidenceFeedback(runId, fieldKey, ev.id)
          .catch(() => []),
      })),
    ).then((results) => {
      if (cancelled) return;
      setFeedbackByEvidence((prev) => {
        const next = { ...prev };
        for (const r of results) {
          next[r.evidenceId] = r.events;
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [currentEntry?.latestRunId, currentField?.id, currentField?.key, currentField?.evidences.length]);

  const nextPendingFieldId = useMemo(() => {
    if (!currentEntry || !currentField) return null;
    const candidates = currentEntry.fields.filter(
      (f) => f.id !== currentField.id && !isFieldResolved(f),
    );
    const prioritized =
      candidates.find((f) => f.agentVerdict === 'conflict') ??
      candidates.find((f) => f.agentVerdict === 'update') ??
      candidates.find((f) => f.agentVerdict === 'insufficient') ??
      candidates[0];
    return prioritized?.id ?? null;
  }, [currentEntry, currentField]);

  const confirmedEntriesCount = useMemo(() => {
    if (!batch) return 0;
    const inListConfirmed = entries.filter(isEntryConfirmed).length;
    return batch.archivedConfirmedCount + inListConfirmed;
  }, [batch, entries]);

  if (reviewMode === 'active_conflicts') {
    return (
      <AdminShell
        active="review"
        onNavigate={onNavigate}
        status={<WorkspaceStatusStrip onNavigate={onNavigate} onRefreshAfterModeChange={loadWorkspaceData} />}
      >
        <section className="flex min-h-[32rem] min-w-0 flex-col overflow-auto rounded-xl border border-slate-200 lg:h-[70dvh]">
          <header className="h-12 px-6 2xl:px-10 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3 shrink-0 bg-white">
            <div className="flex items-center gap-5" role="tablist" aria-label="审核队列模式">
              <button
                type="button"
                role="tab"
                aria-selected={true}
                onClick={() => setReviewMode('active_conflicts')}
                className="h-12 px-1 border-b-2 border-[var(--ink-primary)] text-[13px] font-semibold text-[var(--ink-primary)] flex items-center gap-1.5"
              >
                <span>主动采集冲突（推荐优先）</span>
                <span className="font-mono-num text-xs px-1.5 py-0.5 rounded-[3px] bg-[var(--surface-selected)]">
                  {activeConflictCount}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={false}
                onClick={() => setReviewMode('batches')}
                className="h-12 px-1 border-b-2 border-transparent text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                台账导入条目审核
              </button>
            </div>
          </header>
          <ResearchConflictsView
            onNavigate={onNavigate}
            onPendingCountChange={setActiveConflictCount}
            initialConflictId={initialConflictId}
          />
        </section>
      </AdminShell>
    );
  }

  if (loading) {
    return (
      <AdminShell active="review" onNavigate={onNavigate}>
        <p role="status" className="py-12 text-center text-[13px] text-slate-600">正在加载台账审核工作台…</p>
      </AdminShell>
    );
  }

  if (loadError || !currentEntry || !currentField || !batch) {
    const needsAuth = !session.auth.user && !loadError;
    return (
      <AdminShell
        active="review"
        onNavigate={onNavigate}
        status={<WorkspaceStatusStrip onNavigate={onNavigate} onRefreshAfterModeChange={loadWorkspaceData} />}
      >
        <section className="flex min-h-[32rem] min-w-0 flex-col overflow-auto rounded-xl border border-slate-200 lg:h-[70dvh]">
          <header className="h-12 px-6 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3">
            <div className="flex items-center gap-5" role="tablist" aria-label="审核队列模式">
              <button
                type="button"
                role="tab"
                aria-selected={false}
                onClick={() => setReviewMode('active_conflicts')}
                className="h-12 px-1 border-b-2 border-transparent text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] flex items-center gap-1.5"
              >
                <span>主动采集冲突（推荐优先）</span>
                <span className="font-mono-num text-xs px-1.5 py-0.5 rounded-[3px] bg-[var(--surface-selected)]">
                  {activeConflictCount}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={true}
                onClick={() => setReviewMode('batches')}
                className="h-12 px-1 border-b-2 border-[var(--ink-primary)] text-[13px] font-semibold text-[var(--ink-primary)]"
              >
                台账导入条目审核
              </button>
            </div>
            <button
              type="button"
              onClick={loadWorkspaceData}
              className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2"
            >
              重新加载
            </button>
          </header>
          <div className="flex-1 flex items-center justify-center px-6">
            <div className="max-w-[480px] text-center space-y-3">
              <div className="text-[15px] font-semibold">
                {loadError
                  ? '无法加载台账审核条目'
                  : needsAuth
                    ? '请先登录以进入冲突审核'
                    : '暂无 Excel 台账导入审核条目'}
              </div>
              <p className="text-[13px] text-[var(--ink-secondary)] leading-relaxed">
                {loadError
                  ? loadError
                  : needsAuth
                    ? '请使用管理员、审核员或只读账号登录工作台后查看与裁决冲突队列。'
                    : '尚未通过 Excel 台账导入生成待审批次；可切换至「主动采集冲突」查看最新网页核验冲突，或前往「采集与任务」导入 Excel。'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                {needsAuth ? (
                  <button
                    type="button"
                    onClick={() => sessionStore.openLoginModal()}
                    className="px-4 py-2 rounded-[4px] bg-primary text-white text-[13px] font-medium"
                  >
                    登录工作台账号
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setReviewMode('active_conflicts')}
                      className="px-4 py-2 rounded-[4px] bg-primary text-white text-[13px] font-medium"
                    >
                      查看主动采集冲突
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('intake', { tab: 'excel' })}
                      className="px-4 py-2 rounded-[4px] border border-[var(--border-hairline)] text-[13px] text-[var(--ink-primary)]"
                    >
                      前往导入 Excel 台账
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </section>
      </AdminShell>
    );
  }

  const handleSelectEntry = (entryId: string) => {
    const target = entries.find((e) => e.id === entryId);
    setSelectedEntryId(entryId);
    setReverifyBanner(null);
    setActionError(null);
    setFocusedEvidenceId(null);
    if (target) {
      const prioritized = priorityMode ? [...target.fields].sort((a, b) => priority(a) - priority(b))[0] : undefined;
      setSelectedFieldId(prioritized?.id ?? getDefaultFieldId(target));
      setCheckedUnchangedIds(getEligibleUnchangedIds(target));
    }
  };

  const handleSelectField = (fieldId: string) => {
    setSelectedFieldId(fieldId);
    setFocusedEvidenceId(null);
    setTimelineOpen(false);
    if (rightCollapsed) {
      setRightCollapsed(false);
    }
  };

  const handleFocusEvidence = (evidenceId: string) => {
    setFocusedEvidenceId(evidenceId);
    setTimelineOpen(false);
    if (rightCollapsed) {
      setRightCollapsed(false);
    }
  };

  const jumpToField = (entryId: string, fieldKey: string) => {
    const entry = entries.find((item) => item.id === entryId);
    const field = entry?.fields.find((item) => (item.key ?? item.id) === fieldKey);
    if (!field) return;
    handleSelectEntry(entryId);
    handleSelectField(field.id);
  };

  const jumpToNextRisk = () => {
    const index = pendingRisk.queue.findIndex(({ field }) => field.id === currentField.id);
    const next = pendingRisk.queue[(index + 1) % pendingRisk.queue.length];
    if (!next) return;
    setSearchQuery('');
    setActiveFilter('all');
    jumpToField(next.entry.id, next.field.key ?? next.field.id);
  };

  const handleAssistantRecheck = async (entryId: string, jobId: string) => {
    const api = workbenchRepository.v6;
    if (!api) return;
    await api.waitForAssistantRecheck(jobId);
    const updated = await workbenchRepository.getEntryDetail(entryId);
    if (updated) {
      setEntries((previous) => previous.map((item) => item.id === entryId ? updated : item));
      setReverifyBanner({ entryId, text: `已完成「${updated.name}」的单条补检，历史核验版本已保留。` });
    }
  };

  const handleToggleUnchangedCheck = (fieldId: string) => {
    setCheckedUnchangedIds((prev) =>
      prev.includes(fieldId) ? prev.filter((id) => id !== fieldId) : [...prev, fieldId],
    );
  };

  const handleToggleSelectAllUnchanged = () => {
    const eligible = getEligibleUnchangedIds(currentEntry);
    const allChecked =
      eligible.length > 0 && eligible.every((id) => checkedUnchangedIds.includes(id));
    setCheckedUnchangedIds(allChecked ? [] : eligible);
  };

  const handleBatchConfirmUnchanged = async () => {
    setActionError(null);
    try {
      const updated = await workbenchRepository.batchConfirmUnchanged(
        currentEntry.id,
        checkedUnchangedIds,
        {
          runId: currentEntry.latestRunId,
          reviewer: reviewerName,
          rationale: '批量确认无变化字段，与来源一致。',
        },
      );
      setEntries(updated);
      setCheckedUnchangedIds([]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '批量确认失败。');
    }
  };

  const handleSubmitDecision = async (fieldId: string, payload: DecisionSubmitPayload) => {
    setActionError(null);
    try {
      const updated = await workbenchRepository.submitFieldDecision(
        currentEntry.id,
        fieldId,
        payload,
        { runId: currentEntry.latestRunId },
      );
      setEntries(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交人工裁决失败。');
    }
  };

  const handleSubmitCandidateRevision = async (
    fieldId: string,
    payload: CandidateRevisionPayload,
  ) => {
    setActionError(null);
    try {
      const updated = await workbenchRepository.submitCandidateRevision(
        currentEntry.id,
        fieldId,
        payload,
        { runId: currentEntry.latestRunId },
      );
      setEntries(updated);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交候选文案修订失败。');
      return false;
    }
  };

  const handleReverifyEntry = async () => {
    setActionError(null);
    try {
      const updated = await workbenchRepository.triggerReverifyEntry(currentEntry.id, {
        retrievalMode: 'fixed_sources',
      });
      setEntries(updated);
      setReverifyBanner({
        entryId: currentEntry.id,
        text: `已触发「${currentEntry.name}」重新核验，历史核验版本已保留。`,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '重新核验触发失败。');
    }
  };

  const handleSubmitQualityFeedback = async (
    evidenceId: string,
    payload: QualityFeedbackSubmitPayload,
  ) => {
    setActionError(null);
    const runId = currentEntry.latestRunId ?? 'mock-run';
    const fieldKey = currentField.key ?? currentField.id;
    try {
      const created = await workbenchRepository.submitEvidenceFeedback(
        runId,
        fieldKey,
        evidenceId,
        payload,
      );
      setFeedbackByEvidence((prev) => ({
        ...prev,
        [evidenceId]: [...(prev[evidenceId] ?? []), created],
      }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交证据质量评价失败。');
    }
  };

  const handleRevokeQualityFeedback = async (
    feedbackId: string,
    reviewer: string,
    rationale: string,
  ) => {
    setActionError(null);
    try {
      const revoked = await workbenchRepository.revokeEvidenceFeedback(
        feedbackId,
        reviewer,
        rationale,
      );
      if (revoked.evidenceId) {
        setFeedbackByEvidence((prev) => ({
          ...prev,
          [revoked.evidenceId]: [...(prev[revoked.evidenceId] ?? []), revoked],
        }));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '撤销质量评价失败。');
    }
  };

  const handleProposeExperience = async (payload: ExperienceProposePayload) => {
    setActionError(null);
    try {
      const created = await workbenchRepository.proposeExperience(payload);
      setExperiences((prev) => [created, ...prev]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交候选经验规则失败。');
    }
  };

  const handleDecideExperience = async (
    experienceId: string,
    payload: ExperienceDecisionPayload,
  ) => {
    setActionError(null);
    try {
      const updated = await workbenchRepository.decideExperience(experienceId, payload);
      setExperiences((prev) => prev.map((e) => (e.id === experienceId ? updated : e)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更新经验规则状态失败。');
    }
  };

  return (
    <AdminShell active="review" onNavigate={onNavigate}>
      <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-slate-200 xl:h-[70dvh] xl:min-h-[32rem] xl:flex-row">
      {!leftCollapsed && (
        <EntrySidebar
          batch={batch}
          entries={filteredEntries}
          selectedEntryId={currentEntry.id}
          searchQuery={searchQuery}
          activeFilter={activeFilter}
          confirmedCount={confirmedEntriesCount}
          priorityMode={priorityMode}
          pendingRedlines={pendingRisk.redlines}
          pendingConflicts={pendingRisk.conflicts}
          hasNextRisk={pendingRisk.queue.length > 0}
          onTogglePriority={() => setPriorityMode((previous) => !previous)}
          onNextRisk={jumpToNextRisk}
          onSelectEntry={handleSelectEntry}
          onSearchChange={setSearchQuery}
          onFilterChange={setActiveFilter}
          onCollapse={() => setLeftCollapsed(true)}
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col xl:h-full xl:overflow-hidden">
        <div
          role="tablist"
          aria-label="审核队列模式"
          className="h-10 px-6 border-b border-[var(--border-hairline)] bg-white flex items-center gap-5 shrink-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={false}
            onClick={() => setReviewMode('active_conflicts')}
            className="h-10 px-1 border-b-2 border-transparent text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] flex items-center gap-1.5"
          >
            <span>主动采集冲突（推荐优先）</span>
            <span className="font-mono-num text-xs px-1.5 py-0.5 rounded-[3px] bg-[var(--surface-selected)]">
              {activeConflictCount}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={true}
            onClick={() => setReviewMode('batches')}
            className="h-10 px-1 border-b-2 border-[var(--ink-primary)] text-[12.5px] font-semibold text-[var(--ink-primary)]"
          >
            台账导入条目审核
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden xl:flex-row">
          <FieldComparisonPanel
        entry={currentEntry}
        showModelUsage={session.auth.user?.role === 'admin'}
        selectedFieldId={currentField.id}
        leftCollapsed={leftCollapsed}
        rightCollapsed={rightCollapsed}
        checkedUnchangedIds={checkedUnchangedIds}
        reverifyBanner={reverifyBanner?.entryId === currentEntry.id ? reverifyBanner.text : null}
        actionError={actionError}
        readOnly={readOnly}
        canRunPaidVerify={canRunPaidVerify}
        reviewerName={reviewerName}
        onExpandLeft={() => setLeftCollapsed(false)}
        onToggleRight={() => setRightCollapsed((prev) => !prev)}
        onSelectField={handleSelectField}
        onFocusEvidence={handleFocusEvidence}
        onToggleUnchangedCheck={handleToggleUnchangedCheck}
        onToggleSelectAllUnchanged={handleToggleSelectAllUnchanged}
        onBatchConfirmUnchanged={handleBatchConfirmUnchanged}
        onReverifyEntry={handleReverifyEntry}
        onSubmitCandidateRevision={handleSubmitCandidateRevision}
        onRefreshAll={loadWorkspaceData}
        timelineOpen={timelineOpen && !rightCollapsed}
        onToggleTimeline={currentEntry.entityKey && workbenchRepository.v6 ? () => {
          setTimelineOpen(!(timelineOpen && !rightCollapsed));
          setRightCollapsed(false);
        } : undefined}
        onAssistantRecheck={handleAssistantRecheck}
      />

      {!rightCollapsed && timelineOpen && currentEntry.entityKey && workbenchRepository.v6 ? (
        <EntityTimeline key={`${currentEntry.batchId}:${currentEntry.entityKey}:${currentEntry.latestRunId}`}
          batchId={currentEntry.batchId} entityKey={currentEntry.entityKey}
          onClose={() => setTimelineOpen(false)} onSelect={jumpToField} />
      ) : !rightCollapsed && (
        <EvidenceDrawer
          runId={currentEntry.latestRunId}
          field={currentField}
          readOnly={readOnly}
          reviewerName={reviewerName}
          focusedEvidenceId={focusedEvidenceId}
          feedbackByEvidence={feedbackByEvidence}
          experiences={experiences}
          hasNextPendingField={Boolean(nextPendingFieldId)}
          onCompareVersions={currentEntry.runs[1]?.fieldEvidence ? () => {
            const comparison = document.querySelector<HTMLDetailsElement>('#v6-evidence-versions');
            if (comparison) {
              comparison.open = true;
              comparison.scrollIntoView({ behavior: 'smooth', block: 'start' });
              comparison.querySelector('summary')?.focus({ preventScroll: true });
            }
          } : undefined}
          onCollapse={() => setRightCollapsed(true)}
          onSubmitDecision={handleSubmitDecision}
          onNextPendingField={() => {
            if (nextPendingFieldId) handleSelectField(nextPendingFieldId);
          }}
          onSubmitQualityFeedback={handleSubmitQualityFeedback}
          onRevokeQualityFeedback={handleRevokeQualityFeedback}
          onProposeExperience={handleProposeExperience}
          onDecideExperience={handleDecideExperience}
        />
      )}
        </div>
      </div>
      </div>
    </AdminShell>
  );
};
