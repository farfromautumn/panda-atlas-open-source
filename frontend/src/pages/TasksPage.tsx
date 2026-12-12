import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { workbenchRepository } from '../services';
import {
  canTriggerPaidVerification,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  ExcelMappingFieldKey,
  ExcelPreviewResult,
  ImportDraftPreview,
  NavigateOptions,
  RetrievalMode,
  SimulatedTaskStatus,
  SimulatedVerificationTask,
  TrustedSourceDraft,
  VerifyRunOptions,
  WorkbenchRoute,
} from '../types/verification';

interface TasksPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const TASK_STATUS_META: Record<SimulatedTaskStatus, { label: string; colorClass: string }> = {
  queued: { label: '排队中', colorClass: 'text-[var(--ink-secondary)]' },
  running: { label: '执行中', colorClass: 'text-[var(--ink-primary)] font-medium' },
  completed: { label: '已完成', colorClass: 'text-[var(--status-update)] font-medium' },
  partial_failed: { label: '部分失败', colorClass: 'text-[var(--status-conflict)] font-medium' },
  failed: { label: '执行失败', colorClass: 'text-[var(--status-conflict)] font-medium' },
  interrupted: { label: '已中断', colorClass: 'text-[var(--status-verify)] font-medium' },
};

const EXCEL_MAPPING_FIELDS: Array<{ key: ExcelMappingFieldKey; label: string; required?: boolean }> = [
  { key: 'name', label: '主体', required: true },
  { key: 'category', label: '类别', required: true },
  { key: 'statement', label: '陈述', required: true },
  { key: 'number', label: '序号' },
  { key: 'tier_label', label: '台账层级' },
  { key: 'ledger_status', label: '状态' },
  { key: 'ledger_reason', label: '状态理由' },
  { key: 'ledger_source', label: '数据来源' },
  { key: 'as_of', label: '截至' },
  { key: 'studbook_id', label: '谱系号' },
  { key: 'aliases', label: '别名' },
  { key: 'english_name', label: '英文名' },
  { key: 'pinyin', label: '拼音' },
];

export const ExcelImportTasksContent: React.FC<TasksPageProps> = ({ onNavigate }) => {
  const session = useSessionStore();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [tasks, setTasks] = useState<SimulatedVerificationTask[]>([]);
  const [sources, setSources] = useState<TrustedSourceDraft[]>([]);
  const [preview, setPreview] = useState<ImportDraftPreview | null>(null);
  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [excelPreview, setExcelPreview] = useState<ExcelPreviewResult | null>(null);
  const [columnMapping, setColumnMapping] = useState<ExcelPreviewResult['suggestedMapping']>({});
  const [importedBatchId, setImportedBatchId] = useState<string | null>(null);

  const [selectedFieldKeys, setSelectedFieldKeys] = useState<string[]>([]);
  const [batchTitle, setBatchTitle] = useState<string>('模拟批次 B-02 · 演示样本核验');
  const [showAllPreviewRows, setShowAllPreviewRows] = useState<boolean>(false);

  const [retrievalMode, setRetrievalMode] = useState<RetrievalMode>('fixed_sources');

  const [pageError, setPageError] = useState<string | null>(null);
  const [launchFeedback, setLaunchFeedback] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const loadData = useCallback(async () => {
    if (session.dataMode === 'api' && !session.auth.user) return;
    setPageError(null);
    try {
      const [loadedTasks, loadedSources] = await Promise.all([
        workbenchRepository.listTasks(undefined, session.datasetScope),
        workbenchRepository.listTrustedSources(),
      ]);
      setTasks(loadedTasks);
      setSources(loadedSources);
      setBatchTitle(`批次 B-0${loadedTasks.length + 1} · 核验任务`);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '加载任务列表或可信来源失败。');
    }
  }, [session.dataMode, session.datasetScope, session.auth.user]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Poll active API jobs
  useEffect(() => {
    if (session.dataMode !== 'api') return;
    const activeIds = tasks
      .filter((t) => !t.isSimulated && (t.status === 'queued' || t.status === 'running'))
      .map((t) => t.jobId ?? t.id);
    if (activeIds.length === 0) return;

    const timer = window.setInterval(async () => {
      try {
        const refreshed = await Promise.all(activeIds.map((id) => workbenchRepository.getJob(id)));
        setTasks((prev) =>
          prev.map((item) => refreshed.find((u) => u.id === item.id || u.jobId === item.jobId) ?? item),
        );
      } catch {
        // Ignore transient poll error
      }
    }, 2500);

    return () => window.clearInterval(timer);
  }, [session.dataMode, tasks]);

  const enabledSources = useMemo(() => sources.filter((s) => s.enabled), [sources]);
  const paidAllowed = canTriggerPaidVerification(session.auth.user, session.dataMode);
  const viewerOnly = isViewerRole(session.auth.user);
  const verificationBlockedByRole =
    viewerOnly ||
    !session.auth.user ||
    (!paidAllowed && retrievalMode !== 'test_fixture');

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPageError(null);
    setLaunchFeedback(null);
    setImportedBatchId(null);
    const lower = file.name.toLowerCase();

    try {
      if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || session.dataMode === 'api') {
        const ep = await workbenchRepository.previewExcel(file);
        setExcelFile(file);
        setExcelPreview(ep);
        setColumnMapping(ep.suggestedMapping);
        setPreview(null);
      } else {
        const rawText = await file.text();
        const format: 'csv' | 'json' = lower.endsWith('.json') ? 'json' : 'csv';
        const parsed = await workbenchRepository.parseImportDraft({
          fileName: file.name,
          format,
          rawText,
        });
        setPreview(parsed);
        setExcelFile(null);
        setExcelPreview(null);
        setSelectedFieldKeys(parsed.fields.filter((f) => f.selected).map((f) => f.key));
        setShowAllPreviewRows(false);
        setLaunchFeedback(null);
        setPageError(null);
      }
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '文件解析失败。');
    } finally {
      e.target.value = '';
    }
  };

  const handleSheetChange = async (sheetName: string) => {
    if (!excelFile) return;
    setPageError(null);
    try {
      const ep = await workbenchRepository.previewExcel(excelFile, sheetName);
      setExcelPreview(ep);
      setColumnMapping(ep.suggestedMapping);
      setImportedBatchId(null);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '切换工作表预览失败。');
    }
  };

  const handleToggleField = (key: string) => {
    setSelectedFieldKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleSelectAllFields = () => {
    if (!preview) return;
    setSelectedFieldKeys(preview.fields.map((f) => f.key));
  };

  const handleClearFields = () => {
    setSelectedFieldKeys([]);
  };

  const launchDisabledReason = useMemo(() => {
    if (viewerOnly) {
      return '只读账号仅支持查看';
    }
    if (verificationBlockedByRole) {
      return '请登录管理员或审核员账号后再导入与启动核验。';
    }
    if (!preview && !excelPreview) {
      return '请先上传 .xlsx/.csv/.json 文件';
    }
    if (preview) {
      if (preview.blockingErrors.length > 0 || preview.validRowCount === 0) {
        return '存在阻断性校验错误，暂无可启动的有效样本';
      }
      if (selectedFieldKeys.length === 0) return '至少选择一个待核验字段';
      if (enabledSources.length === 0) return '当前未启用任何可信来源';
    }
    if (excelPreview) {
      if (excelPreview.blockingErrors.length > 0) return '存在阻断性校验错误，请检查源文件';
      if (EXCEL_MAPPING_FIELDS.some(({ key, required }) => required && !columnMapping[key])) {
        return '请映射「主体」「类别」「陈述」列';
      }
    }
    return null;
  }, [
    viewerOnly,
    verificationBlockedByRole,
    preview,
    excelPreview,
    selectedFieldKeys.length,
    enabledSources.length,
    columnMapping,
  ]);

  const handleLaunchBatch = async () => {
    if (launchDisabledReason) return;
    setSubmitting(true);
    setPageError(null);
    setLaunchFeedback(null);

    const verifyOptions: VerifyRunOptions = {
      retrievalMode,
    };

    try {
      if (excelPreview && excelFile) {
        const imported = importedBatchId ? null : await workbenchRepository.importExcel({
          file: excelFile,
          title: batchTitle,
          datasetScope: session.datasetScope,
          sheetName: excelPreview.selectedSheet,
          headerRow: excelPreview.headerRow,
          columnMapping,
          isMockSample: false,
        });
        const batchId = imported ? imported.id ?? imported.batchCode : importedBatchId!;
        setImportedBatchId(batchId);
        const createdJob = await workbenchRepository.startBatchVerification(batchId, verifyOptions);
        setTasks((prev) => [createdJob, ...prev]);
        setLaunchFeedback(
          `已导入工作表「${excelPreview.selectedSheet}」至批次 ${batchId} 并启动核验任务（检索模式：${retrievalMode}）。`,
        );
        return;
      }

      if (preview) {
        const updatedTasks = await workbenchRepository.startSimulatedBatchTask({
          title: batchTitle,
          preview,
          selectedFieldKeys,
          retrievalMode,
        });
        setTasks(updatedTasks);
        setBatchTitle(`模拟批次 B-0${updatedTasks.length + 1} · 演示样本核验`);
        setLaunchFeedback(
          `已创建本地模拟任务「${updatedTasks[0].title}」（共 ${updatedTasks[0].totalEntries} 条，已选 ${selectedFieldKeys.length} 个字段、${enabledSources.length} 个演示来源）。此为前端交互模拟，未连接真实 Agent。`,
        );
      }
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '导入或启动批量核验失败。');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdvanceTask = async (taskId: string) => {
    setPageError(null);
    try {
      const updated = await workbenchRepository.advanceSimulatedTask(taskId);
      setTasks(updated);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '推进模拟进度失败。');
    }
  };

  const handleResumeInterruptedTask = async (task: SimulatedVerificationTask) => {
    setPageError(null);
    try {
      const resumed = await workbenchRepository.resumeJob(task.jobId ?? task.id);
      setTasks((prev) => prev.map((t) => (t.id === task.id ? resumed : t)));
      setLaunchFeedback(`任务「${resumed.title}」已按原配置恢复并继续执行。`);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '恢复中断任务失败。');
    }
  };

  const handleRetryFailed = async (taskId: string) => {
    setPageError(null);
    try {
      const updated = await workbenchRepository.retryFailedTaskItems(taskId);
      setTasks(updated);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '重试失败条目失败。');
    }
  };

  const visiblePreviewRows = useMemo(() => {
    if (!preview) return [];
    return showAllPreviewRows ? preview.rows : preview.rows.slice(0, 6);
  }, [preview, showAllPreviewRows]);

  const needsLoginInApiMode = session.dataMode === 'api' && !session.auth.user;

  return (
    <div className="max-w-[1040px] mx-auto space-y-8">
      {needsLoginInApiMode && (
        <div className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3 text-[13px]">
          <span className="text-[var(--ink-secondary)]">
            请先登录管理员或评审员账号，再上传 Excel 台账、查看批次任务或恢复中断运行。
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

            {launchFeedback && (
              <div
                role="status"
                className="pb-3 border-b border-[var(--border-hairline)] text-[13px] text-[var(--status-update)]"
              >
                {launchFeedback}
              </div>
            )}

            {/* Section 1: Data Import */}
            <section aria-label="数据导入" className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">1. 数据导入</h2>
                <span className="text-[12.5px] text-[var(--ink-secondary)]">
                  支持 .xlsx / .csv / .json（不预冻结正式字段，按上传表头交互映射）
                </span>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv,.json"
                className="hidden"
                onChange={handleFileChange}
              />

              <div className="flex flex-wrap items-center justify-between gap-3 py-3 border-y border-[var(--border-hairline)]">
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    disabled={viewerOnly}
                    title={viewerOnly ? '只读账号仅支持查看' : '上传 Excel / CSV / JSON 台账'}
                    onClick={() => fileInputRef.current?.click()}
                    className="px-3 py-1.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[13px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    上传 Excel / CSV / JSON 文件
                  </button>
                  {viewerOnly && (
                    <span className="text-[12px] text-[var(--ink-secondary)]">只读账号仅支持查看</span>
                  )}
                </div>

                {(preview || excelPreview) && (
                  <button
                    type="button"
                    onClick={() => {
                      setPreview(null);
                      setExcelPreview(null);
                      setExcelFile(null);
                      setSelectedFieldKeys([]);
                      setLaunchFeedback(null);
                    }}
                    className="text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    清除当前导入
                  </button>
                )}
              </div>

              {preview && (
                <div className="space-y-2 text-[13px]">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[var(--ink-secondary)]">
                    <span>
                      已解析：<span className="text-[var(--ink-primary)] font-medium">{preview.fileName}</span>
                    </span>
                    <span className="font-mono-num">共 {preview.rows.length} 条</span>
                    <span className="font-mono-num">识别 {preview.fields.length} 个业务字段</span>
                    <span className="font-mono-num text-[var(--ink-primary)]">
                      通过校验 {preview.validRowCount} 条
                    </span>
                  </div>

                  {preview.blockingErrors.map((err, idx) => (
                    <div key={idx} className="text-[var(--status-conflict)] font-medium">
                      阻断错误：{err}
                    </div>
                  ))}
                  {preview.warnings.map((warn, idx) => (
                    <div key={idx} className="text-[var(--status-verify)]">
                      提示：{warn}
                    </div>
                  ))}
                </div>
              )}

              {excelPreview && (
                <div className="space-y-3 text-[13px]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[var(--ink-secondary)]">
                      <span>
                        工作簿：<span className="text-[var(--ink-primary)] font-medium">{excelPreview.fileName}</span>
                      </span>
                      <span className="font-mono-num">共 {excelPreview.totalRows} 行</span>
                      <span className="font-mono-num">表头 {excelPreview.columns.length} 列</span>
                      {excelPreview.headerRow && <span>表头位于第 {excelPreview.headerRow} 行</span>}
                    </div>

                    {excelPreview.sheets.length > 0 && (
                      <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                        <span>工作表</span>
                        <select
                          value={excelPreview.selectedSheet}
                          onChange={(e) => handleSheetChange(e.target.value)}
                          className="h-8 px-2 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[var(--ink-primary)]"
                        >
                          {excelPreview.sheets.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>

                  {excelPreview.warnings.map((w, idx) => (
                    <div key={idx} className="text-[var(--status-verify)]">
                      提示：{w}
                    </div>
                  ))}
                  {excelPreview.blockingErrors.map((err, idx) => (
                    <div key={idx} className="text-[var(--status-conflict)] font-medium">
                      阻断错误：{err}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Excel column mapping */}
            {excelPreview && (
              <section aria-label="Excel 字段映射" className="space-y-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    2. 列映射与原始行号预览
                  </h2>
                  <span className="text-[12.5px] text-[var(--ink-secondary)]">
                    将检测到的表格列对应至领域字段，保留 source_row_index 原行号追踪
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 py-3 border-y border-[var(--border-hairline)] text-[12.5px]">
                  {EXCEL_MAPPING_FIELDS.map((mf) => (
                    <div key={mf.key} className="space-y-1">
                      <label
                        htmlFor={`excel-map-${mf.key}`}
                        className="block font-medium text-[var(--ink-secondary)]"
                      >
                        {mf.label}
                        {mf.required ? ' *' : ''}
                      </label>
                      <select
                        id={`excel-map-${mf.key}`}
                        value={columnMapping[mf.key] ?? ''}
                        onChange={(e) => {
                          setColumnMapping((prev) => ({ ...prev, [mf.key]: e.target.value }));
                          setImportedBatchId(null);
                        }}
                        className="w-full h-8 px-2 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[var(--ink-primary)]"
                      >
                        <option value="">（不映射 / 留空）</option>
                        {excelPreview.columns.map((col) => (
                          <option key={col} value={col}>
                            {col}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>

                <div className="w-full overflow-x-auto border-b border-[var(--border-hairline)]">
                  <table className="w-full border-collapse text-left bg-white">
                    <thead>
                      <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                        <th className="py-2 px-3 font-medium whitespace-nowrap">原表行号</th>
                        {excelPreview.columns.slice(0, 6).map((col) => (
                          <th key={col} className="py-2 px-3 font-medium whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-hairline)] text-[13px]">
                      {excelPreview.previewRows.slice(0, 6).map((row) => (
                        <tr key={row.sourceRowIndex} className="hover:bg-[var(--surface-subtle)]">
                          <td className="py-2.5 px-3 font-mono-num text-[12px] text-[var(--ink-secondary)]">
                            #{row.sourceRowIndex}
                          </td>
                          {excelPreview.columns.slice(0, 6).map((col) => (
                            <td key={col} className="py-2.5 px-3 max-w-[180px] truncate">
                              {row.values[col] || '—'}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* Section 2B: Dynamic CSV/JSON Field Selection */}
            {preview && preview.fields.length > 0 && (
              <section aria-label="待核验字段选择" className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-baseline gap-2.5">
                    <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                      2. 待核验字段选择
                    </h2>
                    <span className="font-mono-num text-[12.5px] text-[var(--ink-secondary)]">
                      已选 {selectedFieldKeys.length}/{preview.fields.length}
                    </span>
                    <span className="text-[12.5px] text-[var(--ink-secondary)]">
                      字段按导入表头动态识别，非正式业务定义
                    </span>
                  </div>

                  <div className="flex items-center gap-3 text-[12.5px]">
                    <button
                      type="button"
                      onClick={handleSelectAllFields}
                      className="text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={handleClearFields}
                      className="text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    >
                      清空
                    </button>
                  </div>
                </div>

                <div className="w-full border-b border-[var(--border-hairline)]">
                  <table className="w-full table-fixed border-collapse text-left bg-white">
                    <colgroup>
                      <col className="w-[68px]" />
                      <col className="w-[24%]" />
                      <col className="w-[50%]" />
                      <col className="w-[20%]" />
                    </colgroup>
                    <thead>
                      <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                        <th className="py-2 px-3 font-medium">参与</th>
                        <th className="py-2 px-3 font-medium">字段名</th>
                        <th className="py-2 px-3 font-medium">首条非空示例</th>
                        <th className="py-2 px-3 font-medium">非空记录数</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-hairline)] text-[13.5px]">
                      {preview.fields.map((field) => {
                        const checked = selectedFieldKeys.includes(field.key);
                        return (
                          <tr
                            key={field.key}
                            onClick={() => handleToggleField(field.key)}
                            className="cursor-pointer hover:bg-[var(--surface-subtle)] transition-colors"
                          >
                            <td className="py-2.5 px-3" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={checked}
                                aria-label={`选择字段 ${field.label}`}
                                onChange={() => handleToggleField(field.key)}
                                className="w-3.5 h-3.5 rounded-[3px] accent-[var(--ink-primary)] cursor-pointer"
                              />
                            </td>
                            <td className="py-2.5 px-3 font-medium text-[var(--ink-primary)]">
                              {field.label}
                            </td>
                            <td className="py-2.5 px-3 text-[var(--ink-secondary)] truncate">
                              {field.sampleValue}
                            </td>
                            <td className="py-2.5 px-3 font-mono-num text-[12.5px] text-[var(--ink-secondary)]">
                              {field.nonEmptyCount} / {preview.rows.length}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* Section 3: Preview + Retrieval Mode Config & Batch Launch */}
            {(preview || excelPreview) && (
              <section aria-label="导入预览与启动" className="space-y-4">
                {preview && preview.rows.length > 0 && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-baseline gap-2.5">
                        <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                          3. 导入预览
                        </h2>
                        <span className="font-mono-num text-[12.5px] text-[var(--ink-secondary)]">
                          显示 {visiblePreviewRows.length} / {preview.rows.length} 条
                        </span>
                      </div>

                      {preview.rows.length > 6 && (
                        <button
                          type="button"
                          onClick={() => setShowAllPreviewRows((prev) => !prev)}
                          className="text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        >
                          {showAllPreviewRows ? '收起至前 6 条' : `展开全部 ${preview.rows.length} 条`}
                        </button>
                      )}
                    </div>

                    <div className="w-full border-b border-[var(--border-hairline)]">
                      <table className="w-full table-fixed border-collapse text-left bg-white">
                        <colgroup>
                          <col className="w-[48px]" />
                          <col className="w-[104px]" />
                          <col className="w-[132px]" />
                          <col className="w-[44%]" />
                          <col className="w-[26%]" />
                        </colgroup>
                        <thead>
                          <tr className="border-y border-[var(--border-hairline)] h-9 text-[12px] font-medium text-[var(--ink-secondary)]">
                            <th className="py-2 px-3 font-medium">#</th>
                            <th className="py-2 px-3 font-medium">条目编号</th>
                            <th className="py-2 px-3 font-medium">条目名称</th>
                            <th className="py-2 px-3 font-medium">所选字段预览</th>
                            <th className="py-2 px-3 font-medium">校验状态</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-hairline)] text-[13px]">
                          {visiblePreviewRows.map((row) => {
                            const fieldPreviewSummary = selectedFieldKeys
                              .slice(0, 3)
                              .map((k) => `${k}: ${row.values[k] || '—'}`)
                              .join(' · ');

                            return (
                              <tr key={row.rowNumber} className="hover:bg-[var(--surface-subtle)]">
                                <td className="py-2.5 px-3 font-mono-num text-[12px] text-[var(--ink-secondary)]">
                                  {row.rowNumber}
                                </td>
                                <td className="py-2.5 px-3 font-mono-num text-[12.5px] text-[var(--ink-primary)]">
                                  {row.entryCode || (
                                    <span className="text-[var(--status-conflict)]">缺失</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 font-medium text-[var(--ink-primary)] truncate">
                                  {row.entryName || (
                                    <span className="text-[var(--status-conflict)]">缺失</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-[var(--ink-secondary)] truncate">
                                  {selectedFieldKeys.length === 0
                                    ? '未选择待核验字段'
                                    : fieldPreviewSummary}
                                </td>
                                <td className="py-2.5 px-3 leading-snug break-words">
                                  {row.issues.length === 0 ? (
                                    <span className="text-[var(--status-update)]">通过</span>
                                  ) : (
                                    <span className="text-[var(--status-conflict)]">
                                      {row.issues.join('；')}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                {/* Retrieval Options & V3 Switches */}
                <div className="py-3 border-y border-[var(--border-hairline)] space-y-3 text-[13px]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                        检索模式：
                      </span>
                      {(
                        [
                          { key: 'fixed_sources', label: '固定授权来源' },
                          { key: 'dynamic_search', label: '动态检索' },
                          { key: 'test_fixture', label: '离线测试夹具' },
                        ] as Array<{ key: RetrievalMode; label: string }>
                      ).map((opt) => (
                        <label key={opt.key} className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="radio"
                            name="retrieval-mode"
                            value={opt.key}
                            checked={retrievalMode === opt.key}
                            onChange={() => setRetrievalMode(opt.key)}
                            className="accent-[var(--ink-primary)]"
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Launch Control Bar */}
                <div className="pt-1 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      type="text"
                      value={batchTitle}
                      onChange={(e) => {
                        setBatchTitle(e.target.value);
                        setImportedBatchId(null);
                      }}
                      aria-label="批次任务名称"
                      placeholder="输入批次名称"
                      className="w-[260px] h-9 px-3 text-[13px] bg-white border border-[var(--border-hairline)] rounded-[4px] text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none"
                    />
                    <span className="text-[13px] text-[var(--ink-secondary)]">
                      已启用 <span className="text-[var(--ink-primary)] font-medium">{enabledSources.length}</span> 个来源
                    </span>
                    <button
                      type="button"
                      onClick={() => onNavigate('settings', { tab: 'sources' })}
                      className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75"
                    >
                      查看可信来源
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {launchDisabledReason && (
                      <span className="text-[12px] text-[var(--status-conflict)]">
                        {launchDisabledReason}
                      </span>
                    )}
                    {verificationBlockedByRole && !session.auth.user && (
                      <button
                        type="button"
                        onClick={() => sessionStore.openLoginModal()}
                        className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2"
                      >
                        登录审核员账号
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={submitting || Boolean(launchDisabledReason)}
                      onClick={handleLaunchBatch}
                      className="h-9 px-4 rounded-[4px] bg-primary text-white text-[13px] font-medium hover:opacity-90 disabled:bg-[var(--surface-hover)] disabled:text-[var(--ink-secondary)] disabled:border disabled:border-[var(--border-hairline)] disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                    >
                      {importedBatchId ? '启动已导入批次核验' : '导入并启动批量核验'}
                    </button>
                  </div>
                </div>
              </section>
            )}

            {/* Section 4: Task Progress, Resume & Failure Details */}
            <section aria-label="任务进度与失败提示" className="space-y-3 pt-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  批量任务进度 ({tasks.length})
                </h2>
                <span className="text-[12.5px] text-[var(--ink-secondary)]">
                  实时轮询后台任务进度，支持对中断任务断点恢复
                </span>
              </div>

              <div className="border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                {tasks.length === 0 ? (
                  <div className="py-8 text-center text-[13px] text-[var(--ink-secondary)]">
                    当前工作区暂无核验任务记录
                  </div>
                ) : (
                  tasks.map((task) => {
                    const statusMeta = TASK_STATUS_META[task.status] ?? TASK_STATUS_META.queued;
                    const pct =
                      task.totalEntries > 0
                        ? Math.min(100, Math.round((task.processedEntries / task.totalEntries) * 100))
                        : 0;
                    const canAdvanceSim =
                      task.isSimulated && (task.status === 'queued' || task.status === 'running');
                    const canResumeInterrupted = task.status === 'interrupted' && paidAllowed;
                    const hasUnretriedFailures =
                      task.isSimulated && task.failureItems.some((f) => !f.retried);
                    const sourceErrorEntries = Object.entries(task.sourceErrors ?? {});

                    return (
                      <div key={task.id} data-task-card={task.batchCode} className="py-4 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex flex-wrap items-baseline gap-2.5 min-w-0">
                            <span className="text-[14px] font-medium text-[var(--ink-primary)]">
                              {task.title}
                            </span>
                            <span className="font-mono-num text-[12px] text-[var(--ink-secondary)]">
                              {task.batchCode}
                              {task.isSimulated ? ' · 本地模拟' : ' · 正式任务'}
                              {task.retrievalMode ? ` · ${task.retrievalMode}` : ''}
                            </span>
                          </div>

                          <div className="flex items-center gap-3 shrink-0">
                            <span className={`text-[13px] ${statusMeta.colorClass}`}>
                              {statusMeta.label}
                            </span>

                            {task.status === 'interrupted' && (
                              <button
                                type="button"
                                disabled={!canResumeInterrupted}
                                title={
                                  canResumeInterrupted
                                    ? '调用 POST /api/v1/jobs/{id}/resume 恢复断点执行'
                                    : '需评审员身份才可恢复中断任务'
                                }
                                onClick={() => handleResumeInterruptedTask(task)}
                                className="px-2.5 py-1 rounded-[4px] border border-[var(--ink-primary)] bg-white text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                              >
                                恢复中断任务
                              </button>
                            )}

                            {canAdvanceSim && (
                              <button
                                type="button"
                                onClick={() => handleAdvanceTask(task.id)}
                                className="px-2.5 py-1 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] transition-colors whitespace-nowrap"
                              >
                                推进模拟进度
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => onNavigate('review', task.isSimulated ? undefined : { batchId: task.batchCode })}
                              className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-75 whitespace-nowrap"
                            >
                              前往证据审核
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                          <span>
                            文件 {task.sourceFileName} · 更新 {task.updatedAt}
                            {task.errorCode && (
                              <span className="ml-2 text-[var(--status-conflict)]">
                                错误码：{task.errorCode}
                              </span>
                            )}
                          </span>
                          <span className="font-mono-num">
                            已处理 {task.processedEntries}/{task.totalEntries}
                            {task.failedEntries > 0 && (
                              <span className="text-[var(--status-conflict)] font-medium">
                                {' '}
                                · 失败 {task.failedEntries}
                              </span>
                            )}
                          </span>
                        </div>

                        <div className="w-full h-[2px] bg-[var(--border-hairline)] overflow-hidden">
                          <div
                            className={`h-full transition-all duration-200 ${
                              task.status === 'partial_failed' || task.status === 'failed'
                                ? 'bg-[var(--status-conflict)]'
                                : task.status === 'interrupted'
                                  ? 'bg-[var(--status-verify)]'
                                  : 'bg-[var(--ink-primary)]'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        {sourceErrorEntries.length > 0 && (
                          <div className="text-[12px] text-[var(--status-verify)]">
                            来源 / 断点说明：{sourceErrorEntries.map(([k, v]) => `${k}: ${v}`).join('；')}
                          </div>
                        )}

                        {task.failureItems.length > 0 && (
                          <div className="pt-2.5 mt-2 border-t border-[var(--border-hairline)] space-y-2">
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                                异常与失败提示（{task.failureItems.length} 项）
                              </span>
                              {hasUnretriedFailures && (
                                <button
                                  type="button"
                                  onClick={() => handleRetryFailed(task.id)}
                                  className="px-2.5 py-1 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] transition-colors whitespace-nowrap"
                                >
                                  重试失败条目
                                </button>
                              )}
                            </div>

                            <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
                              {task.failureItems.map((item) => (
                                <div
                                  key={item.id}
                                  className="py-2 flex flex-wrap items-baseline justify-between gap-3 text-[12.5px]"
                                >
                                  <div className="min-w-0">
                                    <span className="font-mono-num text-[var(--ink-primary)] font-medium">
                                      {item.entryCode}
                                    </span>{' '}
                                    <span className="text-[var(--ink-primary)] font-medium">
                                      {item.entryName}
                                    </span>
                                    <span className="mx-2 text-[var(--border-hairline)]">·</span>
                                    {item.retried ? (
                                      <span className="text-[var(--status-update)]">
                                        已模拟重试并完成
                                      </span>
                                    ) : (
                                      <span className="text-[var(--status-conflict)]">
                                        {item.reason}
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[var(--ink-secondary)]">{item.suggestion}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
    </div>
  );
};
