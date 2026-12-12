/**
 * Local UI Prototype & V5 API Integration Models (TASK-005-FE-V5).
 *
 * NOTE: Designed to interoperate cleanly with `backend/docs/03_api_contract.md` and V4/V5 backend
 * schemas without freezing partner-pending official entity types, field schemas, or source rules.
 */

import type { SearchProviderId } from './research';
import type { WorkloadMetrics } from './v6';

export * from './research';

export type WorkbenchRoute =
  | 'cover'
  | 'overview'
  | 'intake'
  | 'archive'
  | 'review'
  | 'agent-center'
  | 'export'
  | 'health'
  | 'history'
  | 'settings';
export type IntakeTabKey = 'active' | 'excel';
export type SettingsTabKey = 'ai' | 'banners' | 'sources' | 'experiences' | 'account';

export interface NavigateOptions {
  entryId?: string;
  batchId?: string;
  tab?: string;
  intake?: boolean;
  pandaId?: string;
  conflictId?: string;
  runId?: string;
}

export type DataMode = 'api' | 'mock';
export type UserRole = 'viewer' | 'reviewer' | 'admin' | 'guest_demo';
export type DatasetScope = 'public_demo' | 'institution_official';

export interface AuthUser {
  username: string;
  role: UserRole;
  display_name: string;
  allowed_scopes: DatasetScope[];
}

export interface AuthSession {
  accessToken: string | null;
  user: AuthUser | null;
}

export type AIServiceStatus = 'ready' | 'test_only' | 'attention' | 'budget_reached' | 'unconfigured' | 'unavailable';

export interface HealthStatus {
  demoOpenReadonly?: boolean;
  demoFullExperience?: boolean;
  demoCollectionEnabled?: boolean;
  mirrorReadOnly?: boolean;
  aiServiceStatus?: AIServiceStatus;
  reachable: boolean;
  ready: boolean;
  profileConfigured: boolean;
  verificationMode: 'live' | 'test_fixture' | 'disabled';
  exportEnabled: boolean;
  authEnabled?: boolean;
  intakeDemoEnabled?: boolean;
  retrievalModes?: RetrievalMode[];
  searchProviderConfigured?: boolean;
  excelExportEnabled?: boolean;
  tierRuleStatus?: 'draft_pending_confirmation';
  workspaceMode?: 'production' | 'legacy_dual';
  guestDemoEnabled?: boolean;
  activeResearchEnabled?: boolean;
  searchProvider?: SearchProviderId;
  errorMessage?: string;
}

export type AgentVerdict = 'unchanged' | 'update' | 'conflict' | 'insufficient';

export type HumanReviewStatus =
  | 'pending_confirm'
  | 'needs_field_review'
  | 'needs_adjudication'
  | 'unprocessed'
  | 'accepted'
  | 'rejected'
  | 'deferred'
  | 'needs_recheck';

export type EvidenceTier = 'A_verified' | 'B_inferred' | 'C_unverified';
export type EvidenceKind = 'fetched_evidence' | 'search_snippet' | 'test_fixture';
export type RiskLevel = 'low' | 'medium' | 'high' | 'mandatory_human_review';
export type RiskFlag =
  | 'studbook_name_conflict'
  | 'multi_version_conflict'
  | 'sensitive_identity_pii'
  | 'sensitive_precise_location';
export type RetrievalMode = 'fixed_sources' | 'dynamic_search' | 'test_fixture';

export interface ConflictVariant {
  value: string;
  statement: string;
  evidenceIds: string[];
}

export interface AtomicFact {
  id: string;
  kind: 'identity' | 'birth' | 'location' | 'kinship' | 'event' | 'sex' | 'other';
  original: string;
  subject: string;
  value?: string | null;
  factDate?: string | null;
  location?: string | null;
  current?: boolean;
  evidenceIds: string[];
  evidenceTier: EvidenceTier;
  changeStatus: AgentVerdict;
  reviewStatus: 'pending' | 'accepted' | 'rejected' | 'deferred' | 'needs_recheck';
  riskLevel: RiskLevel;
  riskFlags: RiskFlag[];
  conflictVariants: ConflictVariant[];
  missingReason?: string | null;
}

export interface CandidateDiffChange {
  op?: string;
  type?: string;
  text?: string;
  from?: string;
  to?: string;
}

export interface CandidateDiff {
  original: string;
  revised: string;
  changes: CandidateDiffChange[];
}

export interface GroundingCheck {
  passed: boolean;
  unsupportedClauses: string[];
}

export type CandidateRevisionAction = 'save_edit' | 'request_recheck' | 'reject_candidate';

export interface CandidateRevisionPayload {
  revisedStatement: string;
  reviewer: string;
  rationale: string;
  action: CandidateRevisionAction;
}

export interface MockEvidence {
  id: string;
  versionLabel: string;
  candidateValue: string;
  sourceName: string;
  shortSourceLabel: string;
  excerpt: string;
  highlightText?: string;
  demoUrl: string;
  publishedDate: string; // Empty string '' allowed to represent missing source publication date
  retrievedDate: string;
  retrievedAt?: string;
  sourceNote?: string;
  evidenceKind?: EvidenceKind;
  evidenceTier?: EvidenceTier;
  documentSha256?: string;
  sourceKey?: string;
}

export interface HumanDecisionRecord {
  outcome: 'accepted' | 'rejected' | 'deferred' | 'needs_recheck';
  chosenValue?: string;
  chosenEvidenceId?: string;
  rationale: string;
  decidedAt: string;
  reviewer: string;
}

export interface DecisionSubmitPayload {
  outcome: 'accepted' | 'rejected' | 'deferred' | 'reset' | 'needs_recheck';
  chosenValue?: string;
  chosenEvidenceId?: string;
  rationale: string;
  previousId?: string | null;
  reviewer?: string;
}

export interface EntryField {
  id: string;
  key?: string;
  label: string;
  originalValue: string;
  candidateDisplay: string;
  agentVerdict: AgentVerdict;
  reviewStatus: HumanReviewStatus;
  reviewAgentComment: string;
  evidences: MockEvidence[];
  decision?: HumanDecisionRecord;
  fieldGroup?: string;
  evidenceTier?: EvidenceTier;
  changeStatus?: AgentVerdict;
  riskLevel?: RiskLevel;
  riskFlags?: RiskFlag[];
  atomicFacts?: AtomicFact[];
  conflictVariants?: ConflictVariant[];
  candidateStatement?: string | null;
  candidateDiff?: CandidateDiff | null;
  candidateGroundingCheck?: GroundingCheck | null;
  latestReviewId?: string | null;
}

export interface VerificationRun {
  id?: string;
  runNumber: number;
  timestamp: string;
  summary: string;
  details: string;
  agentNote: string;
  sourceKind?: 'live' | 'test_fixture';
  sourceErrors?: Record<string, string>;
  terminationReason?: string | null;
  modelTokens?: number | null;
  retrievalMode?: RetrievalMode;
  elapsedSeconds?: number | null;
  appliedExperiences?: string[];
  fieldEvidence?: Record<string, MockEvidence[]>;
}

export interface MockEncyclopediaEntry {
  id: string;
  code: string;
  name: string;
  entityType: string;
  batchId: string;
  reviewer: string;
  isDemo: boolean;
  datasetScope?: DatasetScope;
  sourceRowIndex?: number;
  entityKey?: string;
  latestRunId?: string;
  isMockSample?: boolean;
  fields: EntryField[];
  runs: VerificationRun[];
}

export interface BatchSummary {
  id?: string;
  batchCode: string;
  title: string;
  totalEntries: number;
  archivedConfirmedCount: number;
  entityTypeLabel: string;
  lastUpdated: string;
  volunteerNames: string;
  datasetScope?: DatasetScope;
  isMockSample?: boolean;
}

export type EntryFilterKey = 'all' | 'conflict' | 'update' | 'insufficient' | 'confirmed';

export type FieldFilterKey = 'all' | 'conflict' | 'update' | 'insufficient' | 'unresolved';

/* ---- V3 Learning & Evidence Quality Feedback ---- */

export type EvidenceQuality = 'valid' | 'invalid' | 'revoked';

export interface QualityFeedbackEvent {
  id: string;
  evidenceId: string;
  quality: EvidenceQuality;
  reviewer: string;
  rationale: string;
  revokesId?: string | null;
  reviewId?: string;
  createdAt: string;
}

export interface QualityFeedbackSubmitPayload {
  quality: 'valid' | 'invalid';
  reviewId: string;
  reviewer: string;
  rationale: string;
  requestId?: string;
}

export type ExperienceErrorType =
  | 'same_name'
  | 'alias'
  | 'date_semantics'
  | 'historic_migration'
  | 'republication'
  | 'insufficient_evidence';

export interface ExperienceRecord {
  id: string;
  version: number;
  status: 'pending' | 'confirmed' | 'revoked';
  runId: string;
  fieldKey: string;
  reviewId: string;
  evidenceIds: string[];
  errorType: ExperienceErrorType;
  scenario: string;
  correction: string;
  rule: string;
  keywords: string[];
  proposedBy: 'human' | 'model';
  createdAt: string;
  decision?: {
    outcome: 'confirmed' | 'revoked';
    reviewer: string;
    rationale: string;
  } | null;
}

export interface ExperienceProposePayload {
  runId: string;
  fieldKey: string;
  reviewId: string;
  evidenceIds: string[];
  errorType: ExperienceErrorType;
  scenario: string;
  correction: string;
  rule: string;
  keywords: string[];
  proposedBy?: 'human' | 'model';
}

export interface ExperienceDecisionPayload {
  outcome: 'confirmed' | 'revoked';
  expectedVersion: number;
  reviewer: string;
  rationale: string;
}

/* ---- Verification Tasks, Excel Mapping & Jobs ---- */

export type ExcelMappingFieldKey =
  | 'name'
  | 'category'
  | 'statement'
  | 'number'
  | 'tier_label'
  | 'ledger_status'
  | 'ledger_reason'
  | 'ledger_source'
  | 'as_of'
  | 'studbook_id'
  | 'aliases'
  | 'english_name'
  | 'pinyin';

export interface ExcelPreviewResult {
  fileName: string;
  sheets: string[];
  selectedSheet: string;
  headerRow?: number;
  columns: string[];
  suggestedMapping: Partial<Record<ExcelMappingFieldKey, string>>;
  previewRows: Array<{
    sourceRowIndex: number;
    values: Record<string, string>;
    issues: string[];
  }>;
  totalRows: number;
  warnings: string[];
  blockingErrors: string[];
}

export interface VerifyRunOptions {
  retrievalMode: RetrievalMode;
}

export interface DraftImportFieldOption {
  key: string;
  label: string;
  sampleValue: string;
  nonEmptyCount: number;
  selected: boolean;
}

export interface DraftImportRow {
  rowNumber: number;
  entryCode: string;
  entryName: string;
  values: Record<string, string>;
  issues: string[];
}

export interface ImportDraftPreview {
  fileName: string;
  format: 'csv' | 'json';
  rows: DraftImportRow[];
  fields: DraftImportFieldOption[];
  warnings: string[];
  blockingErrors: string[];
  validRowCount: number;
}

export type SimulatedTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'interrupted';

export interface SimulatedTaskFailureItem {
  id: string;
  entryCode: string;
  entryName: string;
  reason: string;
  suggestion: string;
  retryable: boolean;
  retried?: boolean;
}

export interface SimulatedVerificationTask {
  id: string;
  jobId?: string;
  batchCode: string;
  title: string;
  entityTypeLabel: string;
  sourceFileName: string;
  selectedFields: string[];
  enabledSources: string[];
  totalEntries: number;
  processedEntries: number;
  failedEntries: number;
  status: SimulatedTaskStatus;
  createdAt: string;
  updatedAt: string;
  failureItems: SimulatedTaskFailureItem[];
  sourceErrors?: Record<string, string>;
  retrievalMode?: RetrievalMode;
  errorCode?: string | null;
  isSimulated: boolean;
}

/* ---- Trusted Sources Whitelist ---- */

export type TrustedSourceAuthStatus = 'pending_interview' | 'demo_whitelist' | 'paused';

export interface TrustedSourceDraft {
  id: string;
  sourceKey?: string;
  name: string;
  channelOrDomain: string;
  category: string;
  accessScope: string;
  dateRuleDraft: string;
  priority: number;
  enabled: boolean;
  authStatus: TrustedSourceAuthStatus;
  notes: string;
  isDraftDemo: boolean;
  readOnly?: boolean;
  trustScore?: number | null;
}

export type NewTrustedSourceInput = Omit<TrustedSourceDraft, 'id' | 'isDraftDemo'>;

/* ---- History, Batch Metrics & Export ---- */

export interface BatchMetrics {
  workload?: WorkloadMetrics;
  batchCode: string;
  totalEntries: number;
  verifiedEntries: number;
  pendingEntries: number;
  verdictCounts: Record<AgentVerdict, number>;
  tierCounts: Record<EvidenceTier, number>;
  reviewCounts: Record<string, number>;
  mandatoryHumanReviewCount: number;
  totalModelTokens: number | null;
  avgElapsedSeconds: number | null;
  totalEstimatedCost: number | null;
}

export interface HistoryBatchRecord {
  id?: string;
  batchCode: string;
  title: string;
  entityTypeLabel: string;
  createdAt: string;
  lastVerifiedAt: string;
  reviewer: string;
  totalEntries: number;
  confirmedCount: number;
  conflictCount: number;
  updateCount: number;
  insufficientCount: number;
  deferredCount: number;
  status: 'in_review' | 'completed' | 'partial_failed';
  entryIds: string[];
  datasetScope?: DatasetScope;
  isSimulated: boolean;
}

export type ExportSheetKey = 'summary' | 'conflicts' | 'insufficient' | 'evidences' | 'audit_log';

export type ExportFormat = 'csv' | 'json' | 'xlsx';

export interface ExportSheetPreview {
  key: ExportSheetKey;
  label: string;
  rowCount: number;
  columns: string[];
  rows: string[][];
}

export interface ExportPreviewBundle {
  batchCode: string;
  fileName: string;
  format: ExportFormat;
  generatedAt: string;
  sheets: ExportSheetPreview[];
}

export interface GeneratedExportFile {
  fileName: string;
  mimeType: string;
  content: string | Blob;
  generatedAt: string;
}
