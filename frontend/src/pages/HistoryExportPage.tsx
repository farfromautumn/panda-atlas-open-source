import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PublishQueueSection } from '../components/PublishQueueSection';
import { AdminShell } from '../components/admin/AdminShell';
import { WorkloadSummary } from '../components/WorkloadSummary';
import { WorkspaceStatusStrip } from '../components/WorkspaceStatusStrip';
import { getEntryPrimaryStatus, isEntryConfirmed } from '../mocks/mockEntries';
import { workbenchRepository } from '../services';
import { sessionStore, useSessionStore } from '../services/sessionStore';
import {
  BatchMetrics,
  ExportFormat,
  ExportPreviewBundle,
  ExportSheetKey,
  HistoryBatchRecord,
  MockEncyclopediaEntry,
  NavigateOptions,
  WorkbenchRoute,
} from '../types/verification';

interface HistoryExportPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

type ResultFilterKey = 'all' | 'confirmed' | 'conflict' | 'deferred';

const SHEET_OPTIONS: Array<{ key: ExportSheetKey; label: string }> = [
  { key: 'summary', label: '修订汇总表' },
  { key: 'conflicts', label: '冲突裁决表' },
  { key: 'insufficient', label: '待核实清单' },
  { key: 'evidences', label: '原文证据表' },
  { key: 'audit_log', label: '审核操作日志' },
];

const BATCH_STATUS_META: Record<
  HistoryBatchRecord['status'],
  { label: string; colorClass: string }
> = {
  in_review: { label: '审核中', colorClass: 'text-[var(--status-verify)] font-medium' },
  completed: { label: '已完成', colorClass: 'text-[var(--status-update)] font-medium' },
  partial_failed: { label: '部分失败', colorClass: 'text-[var(--status-conflict)] font-medium' },
};

export const HistoryExportPage: React.FC<HistoryExportPageProps> = ({ onNavigate }) => {
  const session = useSessionStore();
  const [exportTab, setExportTab] = useState<'publish_queue' | 'batch_export'>('publish_queue');
  const [batches, setBatches] = useState<HistoryBatchRecord[]>([]);
  const [entries, setEntries] = useState<MockEncyclopediaEntry[]>([]);
  const [metrics, setMetrics] = useState<BatchMetrics | null>(null);
  const [selectedBatchCode, setSelectedBatchCode] = useState<string>('');
  const [resultFilter, setResultFilter] = useState<ResultFilterKey>('all');

  const [previewFormat, setPreviewFormat] = useState<ExportFormat>('csv');
  const [selectedSheets, setSelectedSheets] = useState<ExportSheetKey[]>([
    'summary',
    'conflicts',
    'insufficient',
    'evidences',
    'audit_log',
  ]);
  const [exportBundle, setExportBundle] = useState<ExportPreviewBundle | null>(null);
  const [activeSheetKey, setActiveSheetKey] = useState<ExportSheetKey>('summary');
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    if (session.dataMode === 'api' && !session.auth.user) return;
    setPageError(null);
    try {
      const [loadedBatches, loadedEntries] = await Promise.all([
        workbenchRepository.listHistoryBatches(session.datasetScope),
        workbenchRepository.listEntries(session.datasetScope, selectedBatchCode || undefined).catch(() => []),
      ]);
      setBatches(loadedBatches);
      setEntries(loadedEntries);
      if (loadedBatches.length > 0 && !loadedBatches.some((b) => b.batchCode === selectedBatchCode)) {
        setSelectedBatchCode(loadedBatches[0].batchCode);
      }
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '加载历史批次失败。');
    }
  }, [session.dataMode, session.datasetScope, session.auth.user, selectedBatchCode]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (!selectedBatchCode) return;
    let cancelled = false;

    Promise.all([
      workbenchRepository.getBatchMetrics(selectedBatchCode, session.datasetScope).catch(() => null),
      workbenchRepository
        .buildExportPreview(selectedBatchCode, previewFormat, selectedSheets)
        .catch(() => null),
    ]).then(([loadedMetrics, bundle]) => {
      if (cancelled) return;
      setMetrics(loadedMetrics);
      if (bundle) {
        setExportBundle(bundle);
        if (bundle.sheets.length > 0 && !bundle.sheets.some((s) => s.key === activeSheetKey)) {
          setActiveSheetKey(bundle.sheets[0].key);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [selectedBatchCode, previewFormat, selectedSheets, activeSheetKey, session.datasetScope, session.dataMode]);

  const selectedBatch = useMemo(
    () => batches.find((b) => b.batchCode === selectedBatchCode) ?? batches[0] ?? null,
    [batches, selectedBatchCode],
  );

  const filteredBatchEntries = useMemo(() => {
    if (!selectedBatch) return [];
    const matched = entries.filter((e) => e.batchId === selectedBatch.batchCode);
    if (matched.length === 0) return [];
    return matched.filter((entry) => {
      if (resultFilter === 'confirmed') return isEntryConfirmed(entry);
      if (resultFilter === 'conflict') return getEntryPrimaryStatus(entry) === 'conflict';
      if (resultFilter === 'deferred') {
        return entry.fields.some((f) => f.reviewStatus === 'deferred');
      }
      return true;
    });
  }, [entries, resultFilter, selectedBatch]);

  const activeSheet = useMemo(() => {
    if (!exportBundle || exportBundle.sheets.length === 0) return null;
    return exportBundle.sheets.find((s) => s.key === activeSheetKey) ?? exportBundle.sheets[0];
  }, [exportBundle, activeSheetKey]);

  const toggleSheetSelection = (key: ExportSheetKey) => {
    setSelectedSheets((prev) => {
      if (prev.includes(key)) {
        if (prev.length === 1) return prev;
        return prev.filter((k) => k !== key);
      }
      return [...prev, key];
    });
  };

  const handleDownloadExport = async (format: ExportFormat) => {
    setPageError(null);
    setExportNotice(null);
    try {
      const file = await workbenchRepository.generateExportFile(
        selectedBatchCode,
        format,
        selectedSheets,
      );
      const blob =
        file.content instanceof Blob
          ? file.content
          : new Blob([file.content], { type: file.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      setExportNotice(
        `已生成并下载「${file.fileName}」（${file.generatedAt}）。仅用于人工离线复核，不向小程序生产库自动回写。`,
      );
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '导出文件失败。');
    }
  };

  const tierTotal = metrics
    ? metrics.tierCounts.A_verified + metrics.tierCounts.B_inferred + metrics.tierCounts.C_unverified
    : 0;

  const needsSignIn = session.dataMode === 'api' && !session.auth.user;

  return (
    <AdminShell
      active="history"
      onNavigate={onNavigate}
      status={<WorkspaceStatusStrip onNavigate={onNavigate} onRefreshAfterModeChange={loadHistory} />}
    >
          <div className="max-w-[1080px] mx-auto space-y-8">
            <div>
              <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
                发布与导出
              </h1>
              <p className="mt-1.5 text-[13px] text-[var(--ink-secondary)]">
                复核并批准「小程序待发布队列」，或追溯历史批次、指标统计并导出 5 表 Excel 审核台账与 JSON 审计轨迹。
              </p>
            </div>

            <div
              role="tablist"
              aria-label="发布与导出子视图"
              className="flex items-center gap-6 border-b border-[var(--border-hairline)]"
            >
              {[
                { key: 'publish_queue' as const, label: '小程序待发布队列' },
                { key: 'batch_export' as const, label: '批次台账五表导出' },
              ].map((tab) => {
                const selected = exportTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setExportTab(tab.key)}
                    className={`pb-2.5 text-[13.5px] border-b-2 -mb-px transition-colors whitespace-nowrap ${
                      selected
                        ? 'border-[var(--ink-primary)] text-[var(--ink-primary)] font-semibold'
                        : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {exportTab === 'publish_queue' ? (
              <PublishQueueSection onNavigate={onNavigate} />
            ) : (
              <div className="space-y-8">
            {needsSignIn && (
              <div className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3 text-[13px]">
                <span className="text-[var(--ink-secondary)]">
                  请先登录工作台账号，以查看历史批次统计并导出 Excel / JSON 审核台账。
                </span>
                <button
                  type="button"
                  onClick={() => sessionStore.openLoginModal()}
                  className="px-3.5 py-1.5 rounded-[4px] bg-primary text-white font-medium hover:opacity-90 shrink-0"
                >
                  登录工作台
                </button>
              </div>
            )}

            {pageError && (
              <div
                role="alert"
                className="pb-3 border-b border-[var(--border-hairline)] text-[13px] text-[var(--status-conflict)]"
              >
                {pageError}
              </div>
            )}

            {/* Section 1: Historical Batches */}
            <section aria-label="历史批次" className="space-y-3">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  1. 历史批次 ({batches.length})
                </h2>
                <span className="text-[12.5px] text-[var(--ink-secondary)]">
                  点击批次行可切换统计指标、审核明细与导出范围
                </span>
              </div>

              <div className="w-full max-w-full overflow-x-auto border-b border-[var(--border-hairline)]">
                <table className="w-full min-w-[880px] table-fixed border-collapse text-left bg-white">
                  <colgroup>
                    <col className="w-[82px]" />
                    <col className="w-[29%]" />
                    <col className="w-[74px]" />
                    <col className="w-[74px]" />
                    <col className="w-[18%]" />
                    <col className="w-[138px]" />
                    <col className="w-[88px]" />
                    <col className="w-[84px]" />
                  </colgroup>
                  <thead>
                    <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                      <th className="py-2 px-3 font-medium whitespace-nowrap">批次</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">批次与样本说明</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">条目数</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">已确认</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">冲突 / 更新 / 待核实</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">最近核验</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">状态</th>
                      <th className="py-2 px-3 font-medium whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)] text-[13.5px]">
                    {batches.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-[var(--ink-secondary)]">
                          当前工作区暂无历史批次记录
                        </td>
                      </tr>
                    ) : (
                      batches.map((batch) => {
                        const selected = batch.batchCode === selectedBatchCode;
                        const statusMeta = BATCH_STATUS_META[batch.status];
                        return (
                          <tr
                            key={batch.batchCode}
                            data-history-batch={batch.batchCode}
                            onClick={() => setSelectedBatchCode(batch.batchCode)}
                            className={`cursor-pointer transition-colors ${
                              selected
                                ? 'bg-[var(--surface-selected)]'
                                : 'hover:bg-[var(--surface-subtle)]'
                            }`}
                          >
                            <td className="py-3 px-3 font-mono-num text-[12.5px] font-medium text-[var(--ink-primary)] truncate">
                              {batch.batchCode}
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-medium text-[var(--ink-primary)] truncate">
                                {batch.title}
                              </div>
                              <div className="text-[12px] text-[var(--ink-secondary)] truncate">
                                {batch.entityTypeLabel}
                              </div>
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[13px] text-[var(--ink-primary)]">
                              {batch.totalEntries}
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[13px] text-[var(--ink-primary)]">
                              {batch.confirmedCount}
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[12.5px] text-[var(--ink-secondary)] whitespace-nowrap">
                              <span className="text-[var(--status-conflict)]">{batch.conflictCount}</span>
                              {' / '}
                              <span className="text-[var(--status-update)]">{batch.updateCount}</span>
                              {' / '}
                              <span className="text-[var(--status-verify)]">{batch.insufficientCount}</span>
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[12px] text-[var(--ink-secondary)] whitespace-nowrap">
                              {batch.lastVerifiedAt}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              <span className={`text-[13px] ${statusMeta.colorClass}`}>
                                {statusMeta.label}
                              </span>
                            </td>
                            <td
                              className="py-3 px-3 whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {batch.entryIds.length > 0 || batch.batchCode === 'B-01' ? (
                                <button
                                  type="button"
                                  onClick={() => onNavigate('review')}
                                  className="text-[13px] text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
                                >
                                  进入审核
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setSelectedBatchCode(batch.batchCode)}
                                  className="text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                                >
                                  查看汇总
                                </button>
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

            {/* Minimal Attio Batch Metrics Strip */}
            {metrics && (
              <section
                aria-label="核验统计指标"
                className="py-3.5 border-y border-[var(--border-hairline)] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1.35fr_1.15fr_0.85fr_1fr] gap-4 text-[12.5px]"
              >
                <div className="space-y-1">
                  <div className="text-[var(--ink-secondary)]">核验分布</div>
                  <div className="font-mono-num text-[var(--ink-primary)] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="whitespace-nowrap">无变化 {metrics.verdictCounts.unchanged}</span>
                    <span>·</span>
                    <span className="whitespace-nowrap">更新 {metrics.verdictCounts.update}</span>
                    <span>·</span>
                    <span className="whitespace-nowrap">
                      冲突{' '}
                      <span className="text-[var(--status-conflict)] font-medium">
                        {metrics.verdictCounts.conflict}
                      </span>
                    </span>
                    <span>·</span>
                    <span className="whitespace-nowrap">待核实 {metrics.verdictCounts.insufficient}</span>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="text-[var(--ink-secondary)]" title="判定口径草案，待机构确认">
                    A / B / C 证据层级占比
                  </div>
                  <div className="font-mono-num text-[var(--ink-primary)] whitespace-nowrap">
                    A {metrics.tierCounts.A_verified}（
                    {tierTotal > 0 ? Math.round((metrics.tierCounts.A_verified / tierTotal) * 100) : 0}%） ·
                    B {metrics.tierCounts.B_inferred} · C {metrics.tierCounts.C_unverified}
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="text-[var(--ink-secondary)]">高风险与复核控制</div>
                  <div className="font-mono-num text-[var(--ink-primary)] whitespace-nowrap">
                    必须人工复核{' '}
                    <span className="text-[var(--status-conflict)] font-medium">
                      {metrics.mandatoryHumanReviewCount}
                    </span>{' '}
                    项
                  </div>
                </div>

                {session.auth.user?.role === 'admin' && !metrics.workload && <div className="space-y-1">
                  <div className="text-[var(--ink-secondary)]">模型资源耗时汇总</div>
                  <div className="font-mono-num text-[var(--ink-primary)] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="whitespace-nowrap">
                      Tokens {metrics.totalModelTokens !== null ? metrics.totalModelTokens : '未上报'}
                    </span>
                    <span>·</span>
                    <span className="whitespace-nowrap">
                      平均耗时 {metrics.avgElapsedSeconds !== null ? `${metrics.avgElapsedSeconds}s` : '未上报'}
                    </span>
                  </div>
                </div>}
              </section>
            )}
            {metrics?.workload && <WorkloadSummary metrics={metrics.workload} showModelUsage={session.auth.user?.role === 'admin'} />}

            {/* Section 2: Per-Entry Review Outcomes */}
            <section aria-label="批次审核结果" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  2. {selectedBatchCode ? `批次 ${selectedBatchCode} ` : ''}审核结果明细
                </h2>

                {filteredBatchEntries.length > 0 && (
                  <div className="flex items-center gap-1">
                    {[
                      { key: 'all' as ResultFilterKey, label: '全部' },
                      { key: 'confirmed' as ResultFilterKey, label: '已确认' },
                      { key: 'conflict' as ResultFilterKey, label: '含冲突' },
                      { key: 'deferred' as ResultFilterKey, label: '含待考' },
                    ].map((tab) => {
                      const active = resultFilter === tab.key;
                      return (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setResultFilter(tab.key)}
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
              </div>

              {filteredBatchEntries.length === 0 ? (
                <div className="py-6 px-4 border-y border-[var(--border-hairline)] text-[13px] text-[var(--ink-secondary)]">
                  当前批次暂无详细字段裁决明细，可前往{' '}
                  <button
                    type="button"
                    onClick={() => onNavigate('intake', { tab: 'excel' })}
                    className="text-[var(--ink-primary)] underline underline-offset-2"
                  >
                    采集与任务
                  </button>{' '}
                  查看任务进度或切换其他已核验批次。
                </div>
              ) : (
                <div className="w-full max-w-full overflow-x-auto border-b border-[var(--border-hairline)]">
                  <table className="w-full min-w-[880px] table-fixed border-collapse text-left bg-white">
                    <colgroup>
                      <col className="w-[15%]" />
                      <col className="w-[11%]" />
                      <col className="w-[13%]" />
                      <col className="w-[11%]" />
                      <col className="w-[11%]" />
                      <col className="w-[11%]" />
                      <col className="w-[14%]" />
                      <col className="w-[14%]" />
                    </colgroup>
                    <thead>
                      <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                        <th className="py-2 px-3 font-medium whitespace-nowrap">条目</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">核验次数</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">已处理字段</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">已接受</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">已退回</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">已待考</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">未决冲突</th>
                        <th className="py-2 px-3 font-medium whitespace-nowrap">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-hairline)] text-[13.5px]">
                      {filteredBatchEntries.map((entry) => {
                        const accepted = entry.fields.filter(
                          (f) => f.reviewStatus === 'accepted',
                        ).length;
                        const rejected = entry.fields.filter(
                          (f) => f.reviewStatus === 'rejected',
                        ).length;
                        const deferred = entry.fields.filter(
                          (f) => f.reviewStatus === 'deferred',
                        ).length;
                        const unresolvedConflicts = entry.fields.filter(
                          (f) =>
                            f.agentVerdict === 'conflict' &&
                            f.reviewStatus === 'needs_adjudication',
                        ).length;
                        const resolvedTotal = accepted + rejected + deferred;

                        return (
                          <tr
                            key={entry.id}
                            data-history-entry={entry.id}
                            className="hover:bg-[var(--surface-subtle)]"
                          >
                            <td className="py-3 px-3 font-medium text-[var(--ink-primary)]">
                              {entry.name}
                              <span className="ml-1.5 font-mono-num text-xs font-normal text-[var(--ink-secondary)]">
                                {entry.code}
                              </span>
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[12.5px] text-[var(--ink-secondary)]">
                              {entry.runs.length} 次
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[12.5px] text-[var(--ink-primary)]">
                              {resolvedTotal} / {entry.fields.length}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono-num text-[12.5px] ${
                                accepted > 0
                                  ? 'text-[var(--status-update)] font-medium'
                                  : 'text-[var(--ink-secondary)]'
                              }`}
                            >
                              {accepted}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono-num text-[12.5px] ${
                                rejected > 0
                                  ? 'text-[var(--status-conflict)] font-medium'
                                  : 'text-[var(--ink-secondary)]'
                              }`}
                            >
                              {rejected}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono-num text-[12.5px] ${
                                deferred > 0
                                  ? 'text-[var(--status-verify)] font-medium'
                                  : 'text-[var(--ink-secondary)]'
                              }`}
                            >
                              {deferred}
                            </td>
                            <td className="py-3 px-3 font-mono-num text-[12.5px]">
                              {unresolvedConflicts > 0 ? (
                                <span className="text-[var(--status-conflict)] font-medium">
                                  {unresolvedConflicts} 项待裁决
                                </span>
                              ) : (
                                <span className="text-[var(--ink-secondary)]">0</span>
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => onNavigate('review', { entryId: entry.id })}
                                className="text-[13px] text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
                              >
                                查看审核
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Section 3: Export & Multi-Sheet Live Preview */}
            <section aria-label="导出与预览" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    3. 报告导出与工作表实时预览
                  </h2>
                  <p className="mt-0.5 text-[12.5px] font-medium text-[var(--ink-primary)]">
                    仅导出供人工离线复核，不向小程序生产库自动回写。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDownloadExport('xlsx')}
                    className="h-9 px-3.5 rounded-[4px] bg-primary text-white text-[13px] font-medium hover:opacity-90 transition-opacity whitespace-nowrap"
                  >
                    导出机构审核台账 (.xlsx 多工作表)
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDownloadExport('json')}
                    className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] text-[13px] font-medium hover:bg-[var(--surface-subtle)] transition-colors whitespace-nowrap"
                  >
                    导出 JSON 审计轨迹 (.json)
                  </button>
                </div>
              </div>

              {exportNotice && (
                <div
                  role="status"
                  className="pb-3 border-b border-[var(--border-hairline)] text-[13px] text-[var(--status-update)]"
                >
                  {exportNotice}
                </div>
              )}

              {/* Sheet Selection Checkboxes + Preview Format */}
              <div className="flex flex-wrap items-center justify-between gap-3 py-2.5 border-y border-[var(--border-hairline)] text-[13px]">
                <div className="flex flex-wrap items-center gap-4">
                  <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                    工作表预览选择：
                  </span>
                  {SHEET_OPTIONS.map((sheetOpt) => {
                    const checked = selectedSheets.includes(sheetOpt.key);
                    return (
                      <label
                        key={sheetOpt.key}
                        className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--ink-primary)]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSheetSelection(sheetOpt.key)}
                          className="w-3.5 h-3.5 accent-[var(--ink-primary)]"
                        />
                        <span>{sheetOpt.label}</span>
                      </label>
                    );
                  })}
                </div>

                <div className="flex items-center border border-[var(--border-hairline)] rounded-[4px] p-0.5 bg-white text-[12px]">
                  {(['xlsx', 'json'] as ExportFormat[]).map((fmt) => {
                    const active = previewFormat === fmt || (previewFormat === 'csv' && fmt === 'xlsx');
                    return (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => setPreviewFormat(fmt)}
                        className={`px-2 py-0.5 rounded-[3px] font-medium transition-colors ${
                          active
                            ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)]'
                            : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {fmt === 'xlsx' ? '台账多表视图' : 'JSON 视图'}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Sheet Preview Tabs */}
              {exportBundle && exportBundle.sheets.length > 0 && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {exportBundle.sheets.map((sheet) => {
                      const active = activeSheet?.key === sheet.key;
                      return (
                        <button
                          key={sheet.key}
                          type="button"
                          onClick={() => setActiveSheetKey(sheet.key)}
                          className={`px-2.5 py-1 rounded-[4px] text-[12.5px] whitespace-nowrap transition-colors ${
                            active
                              ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                              : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                          }`}
                        >
                          {sheet.label}（{sheet.rowCount}）
                        </button>
                      );
                    })}
                  </div>

                  {activeSheet && (
                    <div className="w-full overflow-x-auto border-b border-[var(--border-hairline)]">
                      <table className="w-full border-collapse text-left bg-white">
                        <thead>
                          <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                            {activeSheet.columns.map((col) => (
                              <th key={col} className="py-2 px-3 font-medium whitespace-nowrap">
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-hairline)] text-[13px]">
                          {activeSheet.rows.length === 0 ? (
                            <tr>
                              <td
                                colSpan={activeSheet.columns.length}
                                className="py-6 text-center text-[var(--ink-secondary)]"
                              >
                                当前工作表无预览行
                              </td>
                            </tr>
                          ) : (
                            activeSheet.rows.slice(0, 8).map((row, idx) => (
                              <tr key={idx} className="hover:bg-[var(--surface-subtle)]">
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className="py-2.5 px-3 text-[var(--ink-primary)] max-w-[240px] truncate"
                                    title={cell}
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </section>
              </div>
            )}
          </div>
    </AdminShell>
  );
};
