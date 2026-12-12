import type { V6Repository } from '../types/v6';
import {
  AuthSession,
  BatchMetrics,
  BatchSummary,
  CandidateRevisionPayload,
  DatasetScope,
  DecisionSubmitPayload,
  ExcelMappingFieldKey,
  ExcelPreviewResult,
  ExperienceDecisionPayload,
  ExperienceProposePayload,
  ExperienceRecord,
  ExportFormat,
  ExportPreviewBundle,
  ExportSheetKey,
  GeneratedExportFile,
  HealthStatus,
  HistoryBatchRecord,
  ImportDraftPreview,
  MockEncyclopediaEntry,
  NewTrustedSourceInput,
  QualityFeedbackEvent,
  QualityFeedbackSubmitPayload,
  SimulatedVerificationTask,
  TrustedSourceDraft,
  VerifyRunOptions,
} from '../types/verification';

/**
 * Unified data repository interface implemented by both `httpWorkbenchRepository` (live V5 API)
 * and `mockWorkbenchRepository` (offline demo prototype).
 */
export interface WorkbenchRepository {
  v6?: V6Repository;
  // Health & Auth
  checkHealth(): Promise<HealthStatus>;
  login(username: string, password: string): Promise<AuthSession>;
  loginAsGuestDemo(): Promise<AuthSession>;
  logout(): Promise<void>;
  getCurrentUser(): Promise<AuthSession>;

  // Review Workbench
  getBatchSummary(scope?: DatasetScope, batchId?: string): Promise<BatchSummary>;
  listEntries(scope?: DatasetScope, batchId?: string): Promise<MockEncyclopediaEntry[]>;
  getEntryDetail(entryId: string): Promise<MockEncyclopediaEntry | null>;
  batchConfirmUnchanged(
    entryId: string,
    fieldIdsOrKeys: string[],
    options?: { runId?: string; reviewer?: string; rationale?: string },
  ): Promise<MockEncyclopediaEntry[]>;
  submitFieldDecision(
    entryId: string,
    fieldIdOrKey: string,
    payload: DecisionSubmitPayload,
    options?: { runId?: string },
  ): Promise<MockEncyclopediaEntry[]>;
  submitCandidateRevision(
    entryId: string,
    fieldIdOrKey: string,
    payload: CandidateRevisionPayload,
    options?: { runId?: string },
  ): Promise<MockEncyclopediaEntry[]>;
  triggerReverifyEntry(
    entryId: string,
    options?: VerifyRunOptions,
  ): Promise<MockEncyclopediaEntry[]>;

  // V3 Evidence Feedback & Candidate Experiences
  listEvidenceFeedback(
    runId: string,
    fieldKey: string,
    evidenceId: string,
  ): Promise<QualityFeedbackEvent[]>;
  submitEvidenceFeedback(
    runId: string,
    fieldKey: string,
    evidenceId: string,
    payload: QualityFeedbackSubmitPayload,
  ): Promise<QualityFeedbackEvent>;
  revokeEvidenceFeedback(
    feedbackId: string,
    reviewer: string,
    rationale: string,
  ): Promise<QualityFeedbackEvent>;
  listExperiences(): Promise<ExperienceRecord[]>;
  proposeExperience(payload: ExperienceProposePayload): Promise<ExperienceRecord>;
  decideExperience(
    experienceId: string,
    payload: ExperienceDecisionPayload,
  ): Promise<ExperienceRecord>;

  // Tasks, Excel Preview/Import & Jobs
  getDemoImportPreset(
    preset: 'standard' | 'abnormal',
  ): Promise<{ fileName: string; format: 'csv'; rawText: string }>;
  parseImportDraft(input: {
    fileName: string;
    format: 'csv' | 'json';
    rawText: string;
  }): Promise<ImportDraftPreview>;
  previewExcel(file: File, sheetName?: string): Promise<ExcelPreviewResult>;
  importExcel(params: {
    file: File;
    title: string;
    datasetScope: DatasetScope;
    sheetName: string;
    columnMapping: Partial<Record<ExcelMappingFieldKey, string>>;
    headerRow?: number;
    isMockSample: boolean;
  }): Promise<BatchSummary>;
  listTasks(batchId?: string, scope?: DatasetScope): Promise<SimulatedVerificationTask[]>;
  startBatchVerification(
    batchId: string,
    options: VerifyRunOptions,
  ): Promise<SimulatedVerificationTask>;
  getJob(jobId: string): Promise<SimulatedVerificationTask>;
  resumeJob(jobId: string): Promise<SimulatedVerificationTask>;
  startSimulatedBatchTask(params: {
    title: string;
    preview: ImportDraftPreview;
    selectedFieldKeys: string[];
    retrievalMode?: VerifyRunOptions['retrievalMode'];
  }): Promise<SimulatedVerificationTask[]>;
  advanceSimulatedTask(taskId: string): Promise<SimulatedVerificationTask[]>;
  retryFailedTaskItems(taskId: string): Promise<SimulatedVerificationTask[]>;

  // Trusted Sources Whitelist
  listTrustedSources(): Promise<TrustedSourceDraft[]>;
  toggleTrustedSource(sourceId: string): Promise<TrustedSourceDraft[]>;
  addTrustedSourceDraft(input: NewTrustedSourceInput): Promise<TrustedSourceDraft[]>;
  updateTrustedSourceDraft(
    sourceId: string,
    patch: Partial<TrustedSourceDraft>,
  ): Promise<TrustedSourceDraft[]>;
  removeTrustedSourceDraft(sourceId: string): Promise<TrustedSourceDraft[]>;

  // History, Metrics & Export
  listHistoryBatches(scope?: DatasetScope): Promise<HistoryBatchRecord[]>;
  getBatchMetrics(batchCodeOrId: string, scope?: DatasetScope): Promise<BatchMetrics>;
  buildExportPreview(
    batchCode: string,
    format: ExportFormat,
    selectedSheets?: ExportSheetKey[],
  ): Promise<ExportPreviewBundle>;
  generateExportFile(
    batchCode: string,
    format: ExportFormat,
    selectedSheets?: ExportSheetKey[],
  ): Promise<GeneratedExportFile>;
}
