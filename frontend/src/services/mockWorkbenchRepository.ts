import {
  INITIAL_MOCK_ENTRIES,
  MOCK_BATCH,
  isEntryConfirmed,
} from '../mocks/mockEntries';
import {
  DEMO_IMPORT_PRESETS,
  HISTORICAL_ARCHIVED_BATCHES,
  INITIAL_EXPERIENCES,
  INITIAL_SIMULATED_TASKS,
  INITIAL_TRUSTED_SOURCES,
  parseCsvOrJsonDraft,
} from '../mocks/mockWorkflowData';
import {
  AuthSession,
  AuthUser,
  BatchMetrics,
  BatchSummary,
  CandidateRevisionPayload,
  DecisionSubmitPayload,
  ExcelMappingFieldKey,
  ExcelPreviewResult,
  ExperienceDecisionPayload,
  ExperienceProposePayload,
  ExperienceRecord,
  ExportSheetKey,
  ExportSheetPreview,
  HealthStatus,
  HistoryBatchRecord,
  MockEncyclopediaEntry,
  NewTrustedSourceInput,
  QualityFeedbackEvent,
  QualityFeedbackSubmitPayload,
  SimulatedTaskFailureItem,
  SimulatedVerificationTask,
  TrustedSourceDraft,
} from '../types/verification';
import { sessionStore } from './sessionStore';
import { WorkbenchRepository } from './workbenchRepository';

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function nowTimestampLabel(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function csvEscape(cell: string): string {
  if (cell.includes('"') || cell.includes(',') || cell.includes('\n')) {
    return `"${cell.replaceAll('"', '""')}"`;
  }
  return cell;
}

const SHEET_ORDER: ExportSheetKey[] = [
  'summary',
  'conflicts',
  'insufficient',
  'evidences',
  'audit_log',
];

function suggestMappingFromColumns(columns: string[]): Partial<Record<ExcelMappingFieldKey, string>> {
  const pick = (patterns: string[]) =>
    columns.find((col) =>
      patterns.some((p) => col.toLowerCase().includes(p.toLowerCase())),
    ) ?? '';

  return {
    name: pick(['主体', '条目名称', '名称', 'name', 'subject']),
    category: pick(['类别', '条目类型', 'category', 'type']),
    statement: pick(['陈述', '体貌', '说明', 'statement', 'desc']),
    ledger_status: pick(['状态', '公开档案状态', 'status']),
    ledger_source: pick(['数据来源', '来源', 'source']),
    as_of: pick(['截至', '出生日期', '日期', 'as_of', 'date']),
    studbook_id: pick(['谱系号', '条目编号', '编号', 'studbook', 'code']),
    aliases: pick(['别名', 'alias', '昵称']),
  };
}

export function createMockWorkbenchRepository(): WorkbenchRepository {
  const batchSummary: BatchSummary = deepClone(MOCK_BATCH);
  let entriesState: MockEncyclopediaEntry[] = deepClone(INITIAL_MOCK_ENTRIES);
  let tasksState: SimulatedVerificationTask[] = deepClone(INITIAL_SIMULATED_TASKS);
  let sourcesState: TrustedSourceDraft[] = deepClone(INITIAL_TRUSTED_SOURCES);
  let experiencesState: ExperienceRecord[] = deepClone(INITIAL_EXPERIENCES);
  let feedbackState: QualityFeedbackEvent[] = [];
  const archivedHistoryState: HistoryBatchRecord[] = deepClone(HISTORICAL_ARCHIVED_BATCHES);
  const pendingSimulatedFailures = new Map<string, SimulatedTaskFailureItem[]>();

  const buildLiveBatchRecordB01 = (): HistoryBatchRecord => {
    const confirmedInList = entriesState.filter(isEntryConfirmed).length;
    const confirmedCount = Math.min(
      batchSummary.totalEntries,
      batchSummary.archivedConfirmedCount + confirmedInList,
    );

    let conflictCount = 0;
    let updateCount = 0;
    let insufficientCount = 0;
    let deferredCount = 0;

    for (const entry of entriesState) {
      for (const f of entry.fields) {
        if (f.agentVerdict === 'conflict') conflictCount += 1;
        if (f.agentVerdict === 'update') updateCount += 1;
        if (f.agentVerdict === 'insufficient') insufficientCount += 1;
        if (f.reviewStatus === 'deferred') deferredCount += 1;
      }
    }

    const latestRunTimestamp =
      entriesState
        .flatMap((e) => e.runs.map((r) => r.timestamp))
        .sort()
        .at(-1) ?? batchSummary.lastUpdated;

    return {
      id: batchSummary.batchCode,
      batchCode: batchSummary.batchCode,
      title: `${batchSummary.title} · 百科条目演示集`,
      entityTypeLabel: batchSummary.entityTypeLabel,
      createdAt: '2026-12-04 09:00',
      lastVerifiedAt: latestRunTimestamp,
      reviewer: batchSummary.volunteerNames,
      totalEntries: batchSummary.totalEntries,
      confirmedCount,
      conflictCount,
      updateCount,
      insufficientCount,
      deferredCount,
      status: confirmedCount >= batchSummary.totalEntries ? 'completed' : 'in_review',
      entryIds: entriesState.map((e) => e.id),
      datasetScope: 'public_demo',
      isSimulated: true,
    };
  };

  return {
    async checkHealth(): Promise<HealthStatus> {
      const status: HealthStatus = {
        reachable: true,
        ready: true,
        profileConfigured: true,
        verificationMode: 'test_fixture',
        exportEnabled: true,
      };
      sessionStore.setHealth(status);
      return status;
    },

    async login(username: string, password: string): Promise<AuthSession> {
      const cleanUser = username.trim();
      if (!cleanUser || !password.trim()) {
        throw new Error('请输入评审员用户名与口令（离线演示模式无需真实密码）。');
      }
      if (cleanUser === 'guest_demo') {
        return this.loginAsGuestDemo();
      }
      const user: AuthUser = {
        username: cleanUser,
        role: cleanUser.toLowerCase().includes('admin') ? 'admin' : 'reviewer',
        display_name: cleanUser,
        allowed_scopes: ['public_demo', 'institution_official'],
      };
      const token = `mock-session-${Date.now()}`;
      sessionStore.setAuthSession(token, user);
      return { accessToken: token, user };
    },

    async loginAsGuestDemo(): Promise<AuthSession> {
      const guest: AuthUser = {
        username: 'guest_demo',
        role: 'guest_demo',
        display_name: '演示浏览 · 只读',
        allowed_scopes: ['public_demo'],
      };
      sessionStore.setAuthSession(null, guest);
      return { accessToken: null, user: guest };
    },

    async logout(): Promise<void> {
      sessionStore.clearAuthSession();
    },

    async getCurrentUser(): Promise<AuthSession> {
      return sessionStore.getSnapshot().auth;
    },

    async getBatchSummary(scope) {
      const activeScope = scope ?? sessionStore.getSnapshot().datasetScope;
      return {
        ...deepClone(batchSummary),
        title:
          activeScope === 'institution_official'
            ? `${batchSummary.title}（正式工作区占位，暂无机构数据）`
            : batchSummary.title,
        datasetScope: activeScope,
      };
    },

    async listEntries(scope) {
      const activeScope = scope ?? sessionStore.getSnapshot().datasetScope;
      if (activeScope === 'institution_official') {
        // Never leak or present public demo records as official institution data
        return [];
      }
      return deepClone(entriesState);
    },

    async getEntryDetail(entryId) {
      const found = entriesState.find((e) => e.id === entryId);
      return found ? deepClone(found) : null;
    },

    async batchConfirmUnchanged(entryId, fieldIds, options) {
      const stamp = nowTimestampLabel();
      entriesState = entriesState.map((entry) => {
        if (entry.id !== entryId) return entry;
        return {
          ...entry,
          fields: entry.fields.map((field) => {
            if (
              field.agentVerdict === 'unchanged' &&
              field.reviewStatus === 'pending_confirm' &&
              (fieldIds.includes(field.id) || (field.key && fieldIds.includes(field.key)))
            ) {
              return {
                ...field,
                reviewStatus: 'accepted',
                latestReviewId: `mock-rev-${Date.now()}-${field.id}`,
                decision: {
                  outcome: 'accepted',
                  chosenValue: field.candidateDisplay,
                  rationale: options?.rationale || '批量确认无变化字段，与模拟来源一致。',
                  decidedAt: stamp,
                  reviewer: options?.reviewer ?? entry.reviewer,
                },
              };
            }
            return field;
          }),
        };
      });
      return deepClone(entriesState);
    },

    async submitFieldDecision(entryId, fieldId, payload: DecisionSubmitPayload) {
      const stamp = nowTimestampLabel();
      entriesState = entriesState.map((entry) => {
        if (entry.id !== entryId) return entry;
        return {
          ...entry,
          fields: entry.fields.map((field) => {
            if (field.id !== fieldId && field.key !== fieldId) return field;

            if (payload.outcome === 'reset') {
              const defaultStatus =
                field.agentVerdict === 'conflict'
                  ? 'needs_adjudication'
                  : field.agentVerdict === 'update'
                    ? 'needs_field_review'
                    : field.agentVerdict === 'insufficient'
                      ? 'unprocessed'
                      : 'pending_confirm';
              return {
                ...field,
                reviewStatus: defaultStatus,
                decision: undefined,
                latestReviewId: null,
              };
            }

            return {
              ...field,
              reviewStatus: payload.outcome,
              latestReviewId: `mock-rev-${Date.now()}`,
              decision: {
                outcome: payload.outcome,
                chosenValue: payload.chosenValue,
                chosenEvidenceId: payload.chosenEvidenceId,
                rationale: payload.rationale,
                decidedAt: stamp,
                reviewer: payload.reviewer ?? entry.reviewer,
              },
            };
          }),
        };
      });
      return deepClone(entriesState);
    },

    async submitCandidateRevision(entryId, fieldId, payload: CandidateRevisionPayload) {
      const stamp = nowTimestampLabel();
      entriesState = entriesState.map((entry) => {
        if (entry.id !== entryId) return entry;
        return {
          ...entry,
          fields: entry.fields.map((field) => {
            if (field.id !== fieldId && field.key !== fieldId) return field;
            const nextStatus =
              payload.action === 'request_recheck'
                ? 'needs_recheck'
                : payload.action === 'reject_candidate'
                  ? 'rejected'
                  : field.reviewStatus;

            return {
              ...field,
              candidateStatement: payload.revisedStatement,
              candidateDiff: field.candidateDiff
                ? {
                    ...field.candidateDiff,
                    revised: payload.revisedStatement,
                  }
                : {
                    original: field.originalValue,
                    revised: payload.revisedStatement,
                    changes: [
                      { op: 'replace', from: field.originalValue, to: payload.revisedStatement },
                    ],
                  },
              reviewStatus: nextStatus,
              decision:
                payload.action === 'reject_candidate' || payload.action === 'request_recheck'
                  ? {
                      outcome: payload.action === 'reject_candidate' ? 'rejected' : 'needs_recheck',
                      chosenValue:
                        payload.action === 'request_recheck' ? payload.revisedStatement : undefined,
                      rationale: payload.rationale || '候选文案调整',
                      decidedAt: stamp,
                      reviewer: payload.reviewer,
                    }
                  : field.decision,
            };
          }),
        };
      });
      return deepClone(entriesState);
    },

    async triggerReverifyEntry(entryId, options) {
      const stamp = nowTimestampLabel();
      entriesState = entriesState.map((entry) => {
        if (entry.id !== entryId) return entry;
        const nextRunNumber = (entry.runs[0]?.runNumber ?? 0) + 1;
        return {
          ...entry,
          latestRunId: `mock-run-${entry.id}-${nextRunNumber}`,
          runs: [
            {
              id: `mock-run-${entry.id}-${nextRunNumber}`,
              runNumber: nextRunNumber,
              timestamp: stamp,
              summary: '本地模拟重新核验完成（未触发真实抓取）',
              details: '已保留此前历次核验记录与人工裁决状态，仅供单条复查交互演示。',
              agentNote: `单条重核（模拟 · 模式 ${options?.retrievalMode ?? 'fixed_sources'}），保留历史版本。`,
              retrievalMode: options?.retrievalMode ?? 'fixed_sources',
              modelTokens: 960,
              elapsedSeconds: 2.4,
            },
            ...entry.runs,
          ],
        };
      });
      return deepClone(entriesState);
    },

    async listEvidenceFeedback(_runId, _fieldKey, evidenceId) {
      return deepClone(feedbackState.filter((f) => f.evidenceId === evidenceId));
    },

    async submitEvidenceFeedback(
      _runId,
      _fieldKey,
      evidenceId,
      payload: QualityFeedbackSubmitPayload,
    ) {
      const evt: QualityFeedbackEvent = {
        id: `mock-qf-${Date.now()}`,
        evidenceId,
        quality: payload.quality,
        reviewer: payload.reviewer,
        rationale: payload.rationale,
        reviewId: payload.reviewId,
        createdAt: nowTimestampLabel(),
      };
      feedbackState = [...feedbackState, evt];
      return deepClone(evt);
    },

    async revokeEvidenceFeedback(feedbackId, reviewer, rationale) {
      const target = feedbackState.find((f) => f.id === feedbackId);
      const evt: QualityFeedbackEvent = {
        id: `mock-qf-rev-${Date.now()}`,
        evidenceId: target?.evidenceId ?? '',
        quality: 'revoked',
        reviewer,
        rationale,
        revokesId: feedbackId,
        reviewId: target?.reviewId,
        createdAt: nowTimestampLabel(),
      };
      feedbackState = [...feedbackState, evt];
      return deepClone(evt);
    },

    async listExperiences() {
      return deepClone(experiencesState);
    },

    async proposeExperience(payload: ExperienceProposePayload) {
      const created: ExperienceRecord = {
        id: `exp-mock-${Date.now()}`,
        version: 1,
        status: 'pending',
        runId: payload.runId,
        fieldKey: payload.fieldKey,
        reviewId: payload.reviewId,
        evidenceIds: payload.evidenceIds,
        errorType: payload.errorType,
        scenario: payload.scenario,
        correction: payload.correction,
        rule: payload.rule,
        keywords: payload.keywords,
        proposedBy: payload.proposedBy ?? 'human',
        createdAt: nowTimestampLabel(),
        decision: null,
      };
      experiencesState = [created, ...experiencesState];
      return deepClone(created);
    },

    async decideExperience(experienceId, payload: ExperienceDecisionPayload) {
      let updatedRecord: ExperienceRecord | null = null;
      experiencesState = experiencesState.map((exp) => {
        if (exp.id !== experienceId) return exp;
        updatedRecord = {
          ...exp,
          version: exp.version + 1,
          status: payload.outcome,
          decision: {
            outcome: payload.outcome,
            reviewer: payload.reviewer,
            rationale: payload.rationale,
          },
        };
        return updatedRecord;
      });
      if (!updatedRecord) {
        throw new Error('未找到对应的候选经验规则。');
      }
      return deepClone(updatedRecord);
    },

    async getDemoImportPreset(preset) {
      return deepClone(
        preset === 'standard' ? DEMO_IMPORT_PRESETS.standardCsv : DEMO_IMPORT_PRESETS.abnormalCsv,
      );
    },

    async parseImportDraft(input) {
      return parseCsvOrJsonDraft(input);
    },

    async previewExcel(file, sheetName): Promise<ExcelPreviewResult> {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls')) {
        // Offline browser fallback without real Excel binary parser: use clean simulated sheet mapping preview
        const presetParsed = parseCsvOrJsonDraft(DEMO_IMPORT_PRESETS.standardCsv);
        const columns = ['条目编号', '条目名称', '性别', '出生日期', '现居地', '母亲', '体重记录', '体貌与识别特征'];
        return {
          fileName: file.name,
          sheets: ['Sheet1', '备注工作表'],
          selectedSheet: sheetName ?? 'Sheet1',
          columns,
          suggestedMapping: suggestMappingFromColumns(columns),
          previewRows: presetParsed.rows.map((r) => ({
            sourceRowIndex: r.rowNumber + 1,
            values: {
              条目编号: r.entryCode,
              条目名称: r.entryName,
              ...r.values,
            },
            issues: r.issues,
          })),
          totalRows: presetParsed.rows.length,
          warnings: [
            '当前为离线本地模拟模式，浏览器未加载后端 Excel 二进制解析器，已用示例工作表列预览映射界面（真实 .xlsx 解析请连接 V5 后端）。',
          ],
          blockingErrors: [],
        };
      }

      const text = await file.text();
      const format = lowerName.endsWith('.json') ? 'json' : 'csv';
      const parsed = parseCsvOrJsonDraft({ fileName: file.name, format, rawText: text });
      const columns = ['条目编号', '条目名称', ...parsed.fields.map((f) => f.key)];
      return {
        fileName: parsed.fileName,
        sheets: ['Sheet1'],
        selectedSheet: sheetName ?? 'Sheet1',
        columns,
        suggestedMapping: suggestMappingFromColumns(columns),
        previewRows: parsed.rows.map((r) => ({
          sourceRowIndex: r.rowNumber + 1,
          values: {
            条目编号: r.entryCode,
            条目名称: r.entryName,
            ...r.values,
          },
          issues: r.issues,
        })),
        totalRows: parsed.rows.length,
        warnings: parsed.warnings,
        blockingErrors: parsed.blockingErrors,
      };
    },

    async importExcel({ title, datasetScope, file }) {
      const batchCode = `B-0${tasksState.length + 2}`;
      const stamp = nowTimestampLabel();
      return {
        id: batchCode,
        batchCode,
        title: title.trim() || `导入批次 ${batchCode}`,
        totalEntries: 12,
        archivedConfirmedCount: 0,
        entityTypeLabel: `Excel 映射导入（${file.name}）`,
        lastUpdated: stamp,
        volunteerNames: sessionStore.getSnapshot().auth.user?.display_name ?? '评审员',
        datasetScope,
        isMockSample: true,
      };
    },

    async listTasks() {
      return deepClone(tasksState);
    },

    async startBatchVerification(batchId, options) {
      const task = tasksState.find((t) => t.batchCode === batchId || t.id === batchId);
      if (task) return deepClone(task);
      const created: SimulatedVerificationTask = {
        id: `task-mock-${Date.now()}`,
        batchCode: batchId,
        title: `模拟核验批次 ${batchId}`,
        entityTypeLabel: '待访谈确认条目类型（草案）',
        sourceFileName: `${batchId}.xlsx`,
        selectedFields: [],
        enabledSources: sourcesState.filter((s) => s.enabled).map((s) => s.name),
        totalEntries: 12,
        processedEntries: 0,
        failedEntries: 0,
        status: 'running',
        createdAt: nowTimestampLabel(),
        updatedAt: nowTimestampLabel(),
        failureItems: [],
        retrievalMode: options.retrievalMode,
        isSimulated: true,
      };
      tasksState = [created, ...tasksState];
      return deepClone(created);
    },

    async getJob(jobId) {
      const found = tasksState.find((t) => t.id === jobId || t.jobId === jobId);
      if (!found) throw new Error('未找到模拟任务。');
      return deepClone(found);
    },

    async resumeJob(jobId) {
      const stamp = nowTimestampLabel();
      let resumedTask: SimulatedVerificationTask | null = null;
      tasksState = tasksState.map((task) => {
        if (task.id !== jobId && task.jobId !== jobId) return task;
        resumedTask = {
          ...task,
          status: 'completed',
          processedEntries: task.totalEntries,
          updatedAt: stamp,
          sourceErrors: undefined,
        };
        return resumedTask;
      });
      if (!resumedTask) {
        throw new Error('未找到待恢复的任务。');
      }
      return deepClone(resumedTask);
    },

    async startSimulatedBatchTask({ title, preview, selectedFieldKeys, retrievalMode }) {
      const enabledSources = sourcesState.filter((s) => s.enabled).map((s) => s.name);
      const nextNum = tasksState.length + 1;
      const batchCode = `B-0${nextNum}`;
      const stamp = nowTimestampLabel();
      const taskId = `task-${batchCode.toLowerCase()}-${Date.now()}`;

      const derivedFailures: SimulatedTaskFailureItem[] = preview.rows
        .filter((r) => r.issues.length > 0)
        .map((r, idx) => ({
          id: `fail-${taskId}-${idx + 1}`,
          entryCode: r.entryCode || `ROW-${r.rowNumber}`,
          entryName: r.entryName || '未命名条目',
          reason: `导入校验与模拟解析异常：${r.issues.join('；')}（演示）`,
          suggestion: '修正源文件对应行或点击「重试失败条目」验证状态流转。',
          retryable: true,
          retried: false,
        }));

      if (derivedFailures.length > 0) {
        pendingSimulatedFailures.set(taskId, derivedFailures);
      }

      const newTask: SimulatedVerificationTask = {
        id: taskId,
        batchCode,
        title: title.trim() || `模拟批次 ${batchCode} · 演示核验任务`,
        entityTypeLabel: '待访谈确认条目类型（草案）',
        sourceFileName: preview.fileName,
        selectedFields: [...selectedFieldKeys],
        enabledSources,
        totalEntries: preview.rows.length,
        processedEntries: 0,
        failedEntries: 0,
        status: 'running',
        createdAt: stamp,
        updatedAt: stamp,
        failureItems: [],
        retrievalMode: retrievalMode ?? 'fixed_sources',
        isSimulated: true,
      };

      tasksState = [newTask, ...tasksState];
      return deepClone(tasksState);
    },

    async advanceSimulatedTask(taskId) {
      const stamp = nowTimestampLabel();
      tasksState = tasksState.map((task) => {
        if (task.id !== taskId) return task;
        if (task.status !== 'queued' && task.status !== 'running') return task;

        const halfPoint = Math.max(1, Math.ceil(task.totalEntries / 2));
        if (task.processedEntries < halfPoint && task.totalEntries > 1) {
          return {
            ...task,
            status: 'running',
            processedEntries: halfPoint,
            updatedAt: stamp,
          };
        }

        const plannedFailures = pendingSimulatedFailures.get(task.id) ?? [];
        return {
          ...task,
          processedEntries: task.totalEntries,
          failedEntries: plannedFailures.length,
          status: plannedFailures.length > 0 ? 'partial_failed' : 'completed',
          updatedAt: stamp,
          failureItems: deepClone(plannedFailures),
        };
      });
      return deepClone(tasksState);
    },

    async retryFailedTaskItems(taskId) {
      const stamp = nowTimestampLabel();
      tasksState = tasksState.map((task) => {
        if (task.id !== taskId) return task;
        return {
          ...task,
          failedEntries: 0,
          status: 'completed',
          updatedAt: stamp,
          failureItems: task.failureItems.map((item) => ({
            ...item,
            retried: true,
          })),
        };
      });
      pendingSimulatedFailures.delete(taskId);
      return deepClone(tasksState);
    },

    async listTrustedSources() {
      return deepClone([...sourcesState].sort((a, b) => a.priority - b.priority));
    },

    async toggleTrustedSource(sourceId) {
      sourcesState = sourcesState.map((src) =>
        src.id === sourceId ? { ...src, enabled: !src.enabled } : src,
      );
      return deepClone([...sourcesState].sort((a, b) => a.priority - b.priority));
    },

    async addTrustedSourceDraft(input: NewTrustedSourceInput) {
      const created: TrustedSourceDraft = {
        ...input,
        id: `src-draft-${Date.now()}`,
        isDraftDemo: true,
      };
      sourcesState = [...sourcesState, created];
      return deepClone([...sourcesState].sort((a, b) => a.priority - b.priority));
    },

    async updateTrustedSourceDraft(sourceId, patch) {
      sourcesState = sourcesState.map((src) =>
        src.id === sourceId ? { ...src, ...patch, id: src.id, isDraftDemo: true } : src,
      );
      return deepClone([...sourcesState].sort((a, b) => a.priority - b.priority));
    },

    async removeTrustedSourceDraft(sourceId) {
      sourcesState = sourcesState.filter((src) => src.id !== sourceId);
      return deepClone([...sourcesState].sort((a, b) => a.priority - b.priority));
    },

    async listHistoryBatches() {
      const b01 = buildLiveBatchRecordB01();
      const extraTaskBatches: HistoryBatchRecord[] = tasksState
        .filter((t) => t.batchCode !== 'B-01' && t.batchCode !== 'B-00')
        .map((t) => ({
          id: t.batchCode,
          batchCode: t.batchCode,
          title: t.title,
          entityTypeLabel: t.entityTypeLabel,
          createdAt: t.createdAt,
          lastVerifiedAt: t.updatedAt,
          reviewer: '志愿者 A',
          totalEntries: t.totalEntries,
          confirmedCount:
            t.status === 'completed'
              ? t.totalEntries
              : Math.max(0, t.processedEntries - t.failedEntries),
          conflictCount: 0,
          updateCount: 0,
          insufficientCount: 0,
          deferredCount: 0,
          status:
            t.status === 'completed'
              ? 'completed'
              : t.status === 'partial_failed' || t.status === 'failed'
                ? 'partial_failed'
                : 'in_review',
          entryIds: [],
          datasetScope: 'public_demo',
          isSimulated: true,
        }));

      return deepClone([b01, ...extraTaskBatches, ...archivedHistoryState]);
    },

    async getBatchMetrics(batchCodeOrId): Promise<BatchMetrics> {
      if (batchCodeOrId !== 'B-01') {
        return {
          batchCode: batchCodeOrId,
          totalEntries: 10,
          verifiedEntries: 8,
          pendingEntries: 2,
          verdictCounts: { unchanged: 20, update: 4, conflict: 1, insufficient: 3 },
          tierCounts: { A_verified: 22, B_inferred: 3, C_unverified: 3 },
          reviewCounts: { accepted: 22, pending: 6 },
          mandatoryHumanReviewCount: 1,
          totalModelTokens: 9840,
          avgElapsedSeconds: 3.2,
          totalEstimatedCost: null,
        };
      }

      const verdictCounts = { unchanged: 0, update: 0, conflict: 0, insufficient: 0 };
      const tierCounts = { A_verified: 0, B_inferred: 0, C_unverified: 0 };
      const reviewCounts: Record<string, number> = {};
      let mandatoryHumanReviewCount = 0;
      let totalModelTokens = 0;
      let elapsedSum = 0;
      let elapsedCount = 0;

      for (const entry of entriesState) {
        for (const f of entry.fields) {
          verdictCounts[f.agentVerdict] += 1;
          tierCounts[f.evidenceTier ?? 'C_unverified'] += 1;
          reviewCounts[f.reviewStatus] = (reviewCounts[f.reviewStatus] ?? 0) + 1;
          if (f.riskLevel === 'mandatory_human_review') mandatoryHumanReviewCount += 1;
        }
        const latestRun = entry.runs[0];
        if (latestRun?.modelTokens) totalModelTokens += latestRun.modelTokens;
        if (latestRun?.elapsedSeconds) {
          elapsedSum += latestRun.elapsedSeconds;
          elapsedCount += 1;
        }
      }

      return {
        batchCode: batchCodeOrId,
        totalEntries: batchSummary.totalEntries,
        verifiedEntries: entriesState.length,
        pendingEntries: entriesState.filter((e) => !isEntryConfirmed(e)).length,
        verdictCounts,
        tierCounts,
        reviewCounts,
        mandatoryHumanReviewCount,
        totalModelTokens: totalModelTokens || null,
        avgElapsedSeconds: elapsedCount > 0 ? Number((elapsedSum / elapsedCount).toFixed(1)) : null,
        totalEstimatedCost: null,
      };
    },

    async buildExportPreview(batchCode, format, selectedSheets = SHEET_ORDER) {
      const stamp = nowTimestampLabel();
      const activeSet = new Set(selectedSheets.length > 0 ? selectedSheets : SHEET_ORDER);
      const isLiveB01 = batchCode === batchSummary.batchCode;
      const targetTask = tasksState.find((t) => t.batchCode === batchCode);

      const sheets: ExportSheetPreview[] = [];

      if (activeSet.has('summary')) {
        const columns = [
          '批次编号',
          '条目编号',
          '条目名称',
          '字段',
          '原始值',
          '候选/采信值',
          'Agent判断',
          '证据层',
          '人工审核状态',
        ];
        const rows: string[][] = isLiveB01
          ? entriesState.flatMap((entry) =>
              entry.fields.map((f) => [
                batchCode,
                entry.code,
                entry.name,
                f.label,
                f.originalValue,
                f.decision?.chosenValue ?? f.candidateDisplay,
                f.agentVerdict,
                f.evidenceTier ?? 'C_unverified',
                f.reviewStatus,
              ]),
            )
          : [
              [
                batchCode,
                targetTask?.batchCode ?? batchCode,
                targetTask?.title ?? '历史模拟批次',
                '批次汇总',
                '—',
                `共 ${targetTask?.totalEntries ?? 10} 条样本`,
                'simulated',
                'C_unverified',
                targetTask?.status ?? 'partial_failed',
              ],
            ];
        sheets.push({
          key: 'summary',
          label: '修订汇总表',
          rowCount: rows.length,
          columns,
          rows,
        });
      }

      if (activeSet.has('conflicts')) {
        const columns = [
          '条目编号',
          '条目名称',
          '冲突字段',
          '原始值',
          '候选版本数',
          '已采信值',
          '裁决结果',
          '裁决依据',
        ];
        const rows: string[][] = isLiveB01
          ? entriesState.flatMap((entry) =>
              entry.fields
                .filter((f) => f.agentVerdict === 'conflict')
                .map((f) => [
                  entry.code,
                  entry.name,
                  f.label,
                  f.originalValue,
                  String(new Set(f.evidences.map((e) => e.candidateValue)).size),
                  f.decision?.chosenValue ?? '未指定',
                  f.reviewStatus,
                  f.decision?.rationale ?? '待人工裁决',
                ]),
            )
          : [];
        sheets.push({
          key: 'conflicts',
          label: '冲突裁决表',
          rowCount: rows.length,
          columns,
          rows,
        });
      }

      if (activeSet.has('insufficient')) {
        const columns = ['条目编号', '条目名称', '字段', '当前原值', '审核处理', '复核说明'];
        const rows: string[][] = isLiveB01
          ? entriesState.flatMap((entry) =>
              entry.fields
                .filter((f) => f.agentVerdict === 'insufficient' || f.reviewStatus === 'deferred')
                .map((f) => [
                  entry.code,
                  entry.name,
                  f.label,
                  f.originalValue,
                  f.reviewStatus,
                  f.decision?.rationale ?? f.reviewAgentComment,
                ]),
            )
          : [];
        sheets.push({
          key: 'insufficient',
          label: '待核实清单',
          rowCount: rows.length,
          columns,
          rows,
        });
      }

      if (activeSet.has('evidences')) {
        const columns = ['条目名称', '字段', '证据类型', '版本', '候选值', '来源名称', '发布日期', '演示地址'];
        const rows: string[][] = isLiveB01
          ? entriesState.flatMap((entry) =>
              entry.fields.flatMap((f) =>
                f.evidences.map((ev) => [
                  entry.name,
                  f.label,
                  ev.evidenceKind ?? 'fetched_evidence',
                  ev.versionLabel,
                  ev.candidateValue,
                  ev.sourceName,
                  ev.publishedDate || '暂无发布日期',
                  ev.demoUrl,
                ]),
              ),
            )
          : [];
        sheets.push({
          key: 'evidences',
          label: '原文证据表',
          rowCount: rows.length,
          columns,
          rows,
        });
      }

      if (activeSet.has('audit_log')) {
        const columns = ['条目编号', '条目名称', '核验/操作时间', '动作或记录', '审核人/备注'];
        const rows: string[][] = isLiveB01
          ? [
              ...entriesState.flatMap((entry) =>
                entry.fields
                  .filter((f) => Boolean(f.decision))
                  .map((f) => [
                    entry.code,
                    entry.name,
                    f.decision!.decidedAt,
                    `${f.label}：${f.decision!.outcome}`,
                    `${f.decision!.reviewer} · ${f.decision!.rationale}`,
                  ]),
              ),
              ...entriesState.flatMap((entry) =>
                entry.runs.map((r) => [
                  entry.code,
                  entry.name,
                  r.timestamp,
                  `第 ${r.runNumber} 次核验`,
                  r.summary,
                ]),
              ),
            ]
          : [];
        sheets.push({
          key: 'audit_log',
          label: '审核操作日志',
          rowCount: rows.length,
          columns,
          rows,
        });
      }

      return {
        batchCode,
        fileName: `panda_village_${batchCode.toLowerCase()}_demo.${format === 'xlsx' ? 'csv' : format}`,
        format,
        generatedAt: stamp,
        sheets,
      };
    },

    async generateExportFile(batchCode, format, selectedSheets = SHEET_ORDER) {
      const bundle = await this.buildExportPreview(batchCode, format, selectedSheets);

      if (format === 'json') {
        return {
          fileName: `panda_village_${batchCode.toLowerCase()}_demo.json`,
          mimeType: 'application/json;charset=utf-8',
          generatedAt: bundle.generatedAt,
          content: JSON.stringify(
            {
              notice: '仅导出供人工离线复核，不向小程序生产库自动回写（离线虚构演示数据）',
              batchCode: bundle.batchCode,
              generatedAt: bundle.generatedAt,
              sheets: bundle.sheets,
            },
            null,
            2,
          ),
        };
      }

      const sections = bundle.sheets.map((sheet) => {
        const header = sheet.columns.map(csvEscape).join(',');
        const body = sheet.rows.map((r) => r.map(csvEscape).join(','));
        return [`# [${sheet.label}] (${sheet.rowCount} 行)`, header, ...body].join('\n');
      });

      return {
        fileName: `panda_village_${batchCode.toLowerCase()}_demo.csv`,
        mimeType: 'text/csv;charset=utf-8',
        generatedAt: bundle.generatedAt,
        content: `\uFEFF# 仅导出供人工离线复核，不向小程序生产库自动回写\n${sections.join('\n\n')}`,
      };
    },
  };
}
