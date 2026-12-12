export type SearchProviderId =
  | 'builtin_public'
  | 'deepseek_search'
  | 'bocha'
  | 'tavily'
  | 'serper'
  | 'custom_http';

export interface SearchProviderMeta {
  id: SearchProviderId;
  name: string;
  requires_key: boolean;
  default_endpoint: string;
}

export interface SearchSavedConfig {
  provider: SearchProviderId;
  endpoint: string;
  has_key: boolean;
  timeout_seconds: number;
  revision: number;
  tested_at: string | null;
}

export interface SearchSettingsResponse {
  status: string;
  active_provider: SearchProviderId;
  providers: SearchProviderMeta[];
  saved: SearchSavedConfig;
}

export interface SearchTestPayload {
  provider: SearchProviderId;
  endpoint?: string | null;
  api_key?: string | null;
  timeout_seconds: number;
  expected_revision: number;
}

export interface SearchTestResponse {
  ok: boolean;
  provider: SearchProviderId;
  sample_count: number;
  sample_titles: string[];
  tested_at: string;
}

export interface SearchSavePayload {
  provider: SearchProviderId;
  endpoint?: string | null;
  api_key?: string | null;
  timeout_seconds: number;
  expected_revision: number;
}

export type CrawlFallbackProvider = 'local_playwright' | 'firecrawl' | 'disabled';

export interface CrawlServiceSettings {
  provider?: CrawlFallbackProvider;
  has_firecrawl_key?: boolean;
  revision?: number;
  saved?: {
    provider?: CrawlFallbackProvider;
    has_key?: boolean;
    revision?: number;
    firecrawl_endpoint?: string | null;
    updated_at?: string | null;
  };
  firecrawl_endpoint?: string | null;
  playwright_enabled?: boolean;
  fallback_mode?: string;
  updated_at?: string | null;
}

export interface SaveCrawlServiceSettingsPayload {
  provider?: CrawlFallbackProvider;
  firecrawl_api_key?: string | null;
  clear_firecrawl_key?: boolean;
  firecrawl_endpoint?: string | null;
  expected_revision?: number;
}

export type WatchedSiteTrustTier = 'A_official' | 'B_media' | 'C_community';
export type TrustTier = WatchedSiteTrustTier;

export type CandidateSiteStatus = 'pending' | 'confirmed' | 'ignored';

export interface CandidateSite {
  id: string;
  name: string;
  base_url: string;
  domain: string;
  suggested_trust_tier: WatchedSiteTrustTier;
  trust_tier?: WatchedSiteTrustTier | null;
  snippet?: string | null;
  discovery_query?: string | null;
  status: CandidateSiteStatus;
  watched_site_id?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface DiscoverCandidateSitesPayload {
  query: string;
  max_results?: number;
}

export interface ConfirmCandidateSitePayload {
  action: 'confirm' | 'ignore';
  trust_tier?: WatchedSiteTrustTier;
  name?: string;
  crawl_enabled?: boolean;
  notes?: string;
}

export interface ConfirmCandidateSiteResponse {
  candidate: CandidateSite;
  watched_site?: WatchedSite | null;
}

export interface WatchedSite {
  id: string;
  name: string;
  base_url: string;
  domain: string;
  trust_tier: WatchedSiteTrustTier;
  priority: number;
  crawl_enabled: boolean;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface WatchedSiteInput {
  name: string;
  base_url: string;
  trust_tier?: WatchedSiteTrustTier;
  priority?: number;
  crawl_enabled?: boolean;
  notes?: string;
}

export interface LibraryPanda {
  id: string;
  name: string;
  studbook_id: string | null;
  aliases: string[];
  gender: string | null;
  current_location: string | null;
  birth_date: string | null;
  summary: string;
  version: number;
  last_source_url: string | null;
  updated_at: string;
  legacy_panda_id?: number | string | null;
  source_snapshot?: string | null;
  is_auto_updated_recently?: boolean;
}

export type LibraryPandaActorType = 'system' | 'human' | 'seed' | 'rollback';
export type LibraryPandaVersionAction =
  | 'seed'
  | 'auto_applied'
  | 'conflict_resolved'
  | 'manual_edit'
  | 'rollback'
  | 'baseline_rebuild';

export interface LibraryPandaVersionEvidenceRef {
  source_name: string;
  source_url: string;
  verbatim_quote: string;
  published_at?: string | null;
  published_on?: string | null;
}

export interface LibraryPandaVersionRecord {
  id: string;
  panda_id: string;
  version: number;
  base_version: number | null;
  actor_type: LibraryPandaActorType;
  actor_id: string;
  action: LibraryPandaVersionAction;
  changed_fields: string[];
  summary: string;
  structured_snapshot: Record<string, unknown>;
  evidence_refs: LibraryPandaVersionEvidenceRef[];
  trigger_run_id: string | null;
  reason: string;
  rolled_back_from_version: number | null;
  created_at: string;
}

export interface RollbackLibraryPandaPayload {
  target_version: number;
  expected_current_version?: number;
  reason: string;
}

export interface RollbackLibraryPandaResponse {
  panda: LibraryPanda;
  version_record: LibraryPandaVersionRecord;
}

export interface LibraryPandaInput {
  name: string;
  studbook_id?: string | null;
  aliases?: string[];
  gender?: string | null;
  current_location?: string | null;
  birth_date?: string | null;
  summary: string;
}

export type ResearchMode = 'keyword_search' | 'site_crawl' | 'hybrid';
export type ResearchRunStatus = 'queued' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';
export type ResearchStage =
  | 'discovering'
  | 'fetching'
  | 'extracting'
  | 'triaging'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed';

export interface ResearchCounts {
  discovered: number;
  fetched: number;
  fetch_failed: number;
  facts_extracted: number;
  publish_queued: number;
  auto_updated?: number;
  dedupe_skipped?: number;
  irrelevant_skipped?: number;
  conflicts: number;
  needs_verification: number;
  new_panda_candidates?: number;
  unchanged: number;
}

export interface ResearchPageRecord {
  id: string;
  url: string;
  domain: string;
  title: string;
  discovery_method: 'search_hit' | 'watched_site' | 'direct_url';
  is_watched_site: boolean;
  site_name: string | null;
  trust_tier?: WatchedSiteTrustTier | null;
  site_trust_tier?: WatchedSiteTrustTier | null;
  snippet: string;
  fetch_status: 'fetched' | 'failed';
  fetch_error: string | null;
  published_at?: string | null;
  published_on: string | null;
  content_excerpt: string;
  content_sha256: string | null;
}

export type ResearchFactCategory =
  | 'location'
  | 'gender'
  | 'birth'
  | 'identity'
  | 'kinship'
  | 'event'
  | 'other';

export type ResearchRedlineFlag =
  | 'studbook_name_conflict'
  | 'gender_correction'
  | 'sensitive_identity_pii'
  | 'sensitive_precise_location';

export type ResearchTriageOutcome =
  | 'publish_queued'
  | 'conflict_review'
  | 'needs_verification'
  | 'new_panda_candidate'
  | 'unchanged';

export interface ResearchAgentTrace {
  case_id?: string | null;
  thread_id?: string | null;
  panda_name?: string | null;
  verdict?: string | null;
  analysis_reason?: string | null;
  matched_panda_id?: string | null;
  duplicate_panda_ids?: string[];
  overrides_python_hint?: boolean;
  override_reason?: string | null;
  termination_reason?: string | null;
  stop_reason?: string | null;
  nodes_visited?: string[];
  tools_called?: string[];
  rounds?: number;
  search_queries?: string[];
  retrieved_urls?: string[];
  db_queries_used?: number;
  search_rounds?: number;
  retrieval_goal?: string | null;
  retrieval_strategy_history?: Array<Record<string, unknown>>;
  pivot_count?: number;
  consecutive_no_gain?: number;
  recalled_experience_ids?: string[];
  model_tokens?: number;
  schema_fallback?: boolean;
  error_detail?: string | null;
  summary?: string | null;
  reasoning?: string | null;
  trace_inferred?: boolean;
  overrides?: Array<Record<string, unknown>>;
}

export interface ResearchAgentRunTrace {
  termination_reason?: string | null;
  model_tokens?: number;
  schema_fallback?: boolean;
  cases?: ResearchAgentTrace[];
}

export interface ResearchFactRecord {
  id: string;
  page_id: string;
  panda_name: string;
  studbook_id: string | null;
  category: ResearchFactCategory;
  fact_statement: string;
  structured_fields: Record<string, string | null | undefined>;
  verbatim_quote: string;
  quote_grounded: boolean;
  source_url: string;
  source_name: string;
  trust_tier?: WatchedSiteTrustTier | null;
  site_trust_tier?: WatchedSiteTrustTier | null;
  event_time?: string | null;
  valid_from?: string | null;
  published_at?: string | null;
  published_on: string | null;
  evidence_tier: 'A_verified' | 'B_inferred' | 'C_unverified';
  redline_flags: ResearchRedlineFlag[];
  triage_outcome: ResearchTriageOutcome;
  triage_reason: string;
  publish_queue_id: string | null;
  conflict_id: string | null;
  business_applied?: boolean;
  business_version?: number | null;
  corroboration_status?: string | null;
  corroborated_by_url?: string | null;
  agent_trace?: ResearchAgentTrace | null;
}

export interface SupplementalPoolStatus {
  total_pages: number;
  used_pages: number;
  remaining_pages: number;
  per_case?: Record<string, number>;
  per_case_share?: number;
}

export interface ResearchRunSummary {
  id: string;
  mode: ResearchMode;
  query: string;
  panda_id: string | null;
  panda_name: string | null;
  studbook_id: string | null;
  search_provider: SearchProviderId;
  status: ResearchRunStatus;
  current_stage: ResearchStage;
  created_by: string;
  created_at: string;
  finished_at: string | null;
  error: string | null;
  counts: ResearchCounts;
  model_tokens: number;
  supplemental_pool_pages?: number;
  pool_status?: SupplementalPoolStatus | null;
  stop_strategy?: 'adaptive' | 'fixed' | null;
  stop_reason?: string | null;
  cost_rmb?: number | null;
  events?: ResearchRunEvent[];
  agent_trace?: ResearchAgentRunTrace | null;
}

export interface ResearchRunEvent {
  id: string;
  run_id: string;
  seq: number;
  created_at: string;
  actor: 'system' | 'crawler' | 'screener' | 'supervisor' | 'retrieval_agent' | 'review_agent' | string;
  kind: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface ResearchRunDetail extends ResearchRunSummary {
  pages: ResearchPageRecord[];
  facts: ResearchFactRecord[];
}

export interface CreateResearchRunPayload {
  mode: ResearchMode;
  query?: string;
  panda_id?: string | null;
  panda_name?: string | null;
  studbook_id?: string | null;
  site_ids?: string[];
  direct_urls?: string[];
  /** 本次网页采集上限（范围 1–1000，推荐 20 / 100 / 500 / 1000） */
  max_pages?: number;
  /** 本次批量补检池页数（范围 0–100，与 max_pages 解耦） */
  supplemental_pool_pages?: number;
  /** 检索 Agent 停止策略：adaptive 自适应收益收口（默认）/ fixed 固定页数兜底 */
  stop_strategy?: 'adaptive' | 'fixed';
}

export type ResearchConflictType =
  | 'baseline_conflict'
  | 'multi_source_competing'
  | 'redline_mandatory_review'
  | 'identity_mismatch';

export interface ResearchConflictEvidence {
  fact_id: string;
  statement: string;
  verbatim_quote: string;
  source_name: string;
  source_url: string;
  event_time?: string | null;
  valid_from?: string | null;
  published_at?: string | null;
  published_on: string | null;
  observed_on?: string | null;
  evidence_tier: 'A_verified' | 'B_inferred' | 'C_unverified';
  trust_tier?: WatchedSiteTrustTier | null;
  is_watched_site: boolean;
}

export type ResearchConflictResolutionAction =
  | 'approve_candidate'
  | 'keep_baseline'
  | 'mark_uncertain'
  | 'confirm_identity';

export interface ResearchConflictRecord {
  id: string;
  run_id: string;
  panda_id: string | null;
  panda_name: string;
  studbook_id: string | null;
  category: ResearchFactCategory;
  conflict_type: ResearchConflictType;
  redline_flags: ResearchRedlineFlag[];
  baseline_summary: string;
  competing_evidences: ResearchConflictEvidence[];
  status: 'pending' | 'resolved';
  resolution_action: ResearchConflictResolutionAction | null;
  chosen_statement: string | null;
  rationale: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  rechecked_at?: string | null;
  agent_trace?: ResearchAgentTrace | null;
}

export interface CandidateBaseline {
  id: string;
  name: string | null;
  studbook_id: string | null;
  gender: string | null;
  birth_date: string | null;
  death_date?: string | null;
  current_location: string | null;
  summary: string | null;
  legacy_panda_id?: number | string | null;
}

export interface FieldComparisonEvidence {
  verbatim_quote: string | null;
  source_url: string | null;
  source_name: string | null;
  published_on: string | null;
}

export interface FieldComparisonSource {
  fact_id: string | null;
  candidate_value: string | null;
  source_name: string | null;
  source_url: string | null;
  published_on: string | null;
  verbatim_quote: string | null;
  status: FieldComparisonStatus | null;
}

export type FieldComparisonStatus = 'missing_baseline' | 'match' | 'new_value' | 'conflict';

export interface FieldComparisonItem {
  field_key: string;
  field_label: string;
  baseline_value: string | null;
  candidate_value: string | null;
  fact_id: string | null;
  evidence: FieldComparisonEvidence;
  supporting_sources?: FieldComparisonSource[];
  status: FieldComparisonStatus;
  conflict_id: string | null;
}

export interface TimelineEventEvidence {
  verbatim_quote: string | null;
  source_url: string | null;
  source_name: string | null;
}

export interface TimelineEventItem {
  event_time: string | null;
  date_kind?: 'event' | 'collected' | null;
  statement: string | null;
  fact_id: string | null;
  evidence: TimelineEventEvidence;
}

export type ReviewStateMode = 'identity_insufficient' | 'conflict_ready';

export interface ReviewBrief {
  headline: string;
  summary: string;
  web_clue_summary?: string | null;
  recommended_action: ResearchConflictResolutionAction;
  recommended_panda_id: string | null;
  recommended_statement: string | null;
  draft_rationale: string;
}

export interface ShortlistedCandidate {
  panda_id?: string | null;
  name?: string | null;
  studbook_id?: string | null;
  gender?: string | null;
  birth_date?: string | null;
  death_date?: string | null;
  current_location?: string | null;
  badge?: string | null;
  fact_id?: string | null;
  statement?: string | null;
  source_name?: string | null;
  source_url?: string | null;
  published_on?: string | null;
  evidence_tier?: 'A_verified' | 'B_inferred' | 'C_unverified' | null;
  trust_tier?: WatchedSiteTrustTier | null;
  is_watched_site?: boolean;
  profile_summary?: string | null;
  compare_note?: string | null;
  reason: string;
  draft_rationale?: string;
}

export interface ExcludedCandidate {
  panda_id?: string | null;
  name?: string | null;
  studbook_id?: string | null;
  gender?: string | null;
  birth_date?: string | null;
  death_date?: string | null;
  fact_id?: string | null;
  statement?: string | null;
  reason: string;
}

export interface ResearchReviewCard extends ResearchConflictRecord {
  analysis_reason: string;
  panda_death_date?: string | null;
  panda_photo_url?: string | null;
  candidate_baselines: CandidateBaseline[];
  field_comparisons: FieldComparisonItem[];
  timeline_events: TimelineEventItem[];
  chosen_panda_id: string | null;
  rechecked_at?: string | null;
  agent_trace?: ResearchAgentTrace | null;
  state_mode?: ReviewStateMode;
  review_brief?: ReviewBrief | null;
  shortlisted_candidates?: ShortlistedCandidate[];
  excluded_candidates?: ExcludedCandidate[];
  pool_status?: SupplementalPoolStatus | null;
}

export type RationaleOrigin = 'ai_prefilled_confirmed' | 'human_edited';

export interface ResolveResearchConflictPayload {
  action: ResearchConflictResolutionAction;
  chosen_statement?: string | null;
  candidate_panda_id?: string | null;
  rationale: string;
  rationale_origin?: RationaleOrigin | null;
}

export interface RetriageRunResult {
  run: ResearchRunDetail;
  before_counts: ResearchCounts;
  after_counts: ResearchCounts;
  pages: number;
  cached_pages: number;
  reextracted_pages: number;
  skipped_pages: number;
  model_tokens: number;
  archived: { facts: number; conflicts: number; queue: number };
}

export type PublishQueueOrigin = 'auto_no_conflict' | 'conflict_resolved';
export type PublishQueueStatus = 'pending' | 'approved' | 'rejected';

export interface PublishQueueItem {
  id: string;
  run_id: string;
  panda_id: string | null;
  panda_name: string;
  studbook_id: string | null;
  category: ResearchFactCategory;
  before_summary: string;
  after_summary: string;
  structured_fields: Record<string, string | null | undefined>;
  evidence_tier: 'A_verified' | 'B_inferred' | 'C_unverified';
  baseline_version?: number | null;
  baseline_field_value?: string | null;
  change_reason?: string | null;
  source_name: string;
  source_url: string;
  verbatim_quote: string;
  event_time?: string | null;
  valid_from?: string | null;
  published_at?: string | null;
  published_on: string | null;
  origin: PublishQueueOrigin;
  business_applied?: boolean;
  business_version?: number | null;
  status: PublishQueueStatus;
  reviewed_by: string | null;
  review_note: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface PublishQueueDecisionPayload {
  action: 'approve' | 'reject';
  note?: string;
}

export interface PublishQueueBatchDecisionPayload {
  item_ids: string[];
  action: 'approve' | 'reject';
  note?: string;
}

export interface PublishQueueBatchDecisionItem {
  id: string;
  outcome: 'decided' | 'skipped';
  status?: PublishQueueStatus;
  item?: PublishQueueItem;
  reason?: string;
}

export interface PublishQueueBatchDecisionResult {
  total: number;
  succeeded: number;
  skipped: number;
  items: PublishQueueBatchDecisionItem[];
}

/* ---- Research Copilot Chat & Controlled Single-Conflict Recheck ---- */

export interface CopilotHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface CopilotContextPayload {
  route?: string | null;
  run_id?: string | null;
  conflict_id?: string | null;
  panda_id?: string | null;
  focus_type?: 'panda' | 'conflict' | 'evidence' | 'agent_trace' | 'run' | null;
  focus_id?: string | null;
}

export interface CopilotChatPayload {
  message: string;
  history?: CopilotHistoryTurn[];
  context?: CopilotContextPayload;
}

export interface CopilotCitation {
  type: 'panda' | 'conflict' | 'evidence' | 'agent_trace';
  id: string;
  label: string;
  url?: string | null;
  quote?: string | null;
}

export interface CopilotSuggestedAction {
  kind: 'recheck_conflict' | 'fill_rationale' | 'open_panda' | 'open_conflict';
  label: string;
  conflict_id?: string | null;
  panda_id?: string | null;
  draft_rationale?: string | null;
  read_only?: boolean;
}

export interface CopilotPriorityItem {
  conflict_id: string;
  panda_name: string;
  conflict_type: string;
  reason: string;
  priority: 'high' | 'medium';
}

export interface CopilotWorkbenchSync {
  conflict_id: string;
  card: {
    conflict_id: string;
    panda_id: string | null;
    panda_name: string;
    conflict_type: ResearchConflictType;
    analysis_reason: string | null;
    state_mode: ResearchReviewCard['state_mode'];
    review_brief: ResearchReviewCard['review_brief'];
  };
  pool_status?: SupplementalPoolStatus | null;
  updated_fields: {
    rationale?: string | null;
    recommended_action?: ResearchConflictResolutionAction | null;
    recommended_statement?: string | null;
  };
}

export interface CopilotChatResponse {
  answer: string;
  citations: CopilotCitation[];
  suggested_actions: CopilotSuggestedAction[];
  priority_items: CopilotPriorityItem[];
  tools_used: string[];
  model_tokens: number;
  grounded: boolean;
  context_summary: Record<string, unknown>;
  stripped_citations: number;
  stop_reason?: string | null;
  workbench_sync?: CopilotWorkbenchSync | null;
}

export interface ConflictRecheckPayload {
  focus_query?: string | null;
  allow_web_search?: boolean;
  expected_status?: 'pending';
  max_rounds?: number;
  max_pages?: number;
}

/* ---- V3 Admin & Operations Centre ---- */

export interface DbHealthMember {
  id: string;
  legacy_panda_id: string | number | null;
  name: string | null;
  gender: string | null;
  birth_date: string | null;
  current_location: string | null;
  die_time: string | null;
}

export interface DbHealthDuplicateGroup {
  studbook_id: string;
  count: number;
  members: DbHealthMember[];
}

export interface DbHealthParentLink {
  id: string;
  name: string | null;
  studbook_id: string | null;
  parent_type: 'father' | 'mother';
  parent_legacy_id: string;
}

export interface DbHealthDeathMismatch {
  id: string;
  name: string | null;
  studbook_id: string | null;
  keyword: string;
  summary_excerpt: string;
}

export interface DbHealthBirthAnomaly {
  id: string;
  name: string | null;
  studbook_id: string | null;
  birth_date: string | null;
  die_time: string | null;
  anomaly: string;
  detail: string;
}

export interface DbHealthReport {
  available: boolean;
  generated_at: string;
  scan_ms: number;
  ai_cost_cny: number;
  scan_mode: 'deterministic_rules';
  total_pandas: number;
  duplicate_studbook_groups: DbHealthDuplicateGroup[];
  duplicate_studbook_group_count: number;
  duplicate_studbook_row_count: number;
  dangling_parent_links: DbHealthParentLink[];
  dangling_parent_count: number;
  missing_location_count: number;
  deceased_count: number;
  alive_count: number;
  death_text_mismatches: { total: number; preview: DbHealthDeathMismatch[] };
  birth_date_anomalies: { total: number; items: DbHealthBirthAnomaly[] };
}

export interface OperationsFilterStat extends OperationsNodeStat {
  dedupe_skipped?: number;
  irrelevant_skipped?: number;
  unchanged_skipped?: number;
  direct_rules?: number;
  extracted_facts?: number;
}

export interface OperationsNodeStat {
  visits: number;
  runs: number;
  label: string;
  pending_conflicts?: number;
  pending_publish?: number;
}

export interface OperationsSummary {
  generated_at: string;
  read_only: boolean;
  kpis: {
    total_pandas: number;
    panda_versions: number;
    verified_pages: number;
    facts: number;
    runs: number;
    completed_runs: number;
    ai_calls: number;
    pending_conflicts: number;
    pending_publish: number;
  };
  latest_run: {
    id: string;
    mode: ResearchMode;
    status: ResearchRunStatus;
    status_label: string;
    created_at: string;
    finished_at: string | null;
    duration_seconds: number | null;
    model_tokens: number | null;
    termination_reason: string | null;
    stop_reason_label: string;
    counts: ResearchCounts;
  } | null;
  node_stats: {
    discover: OperationsNodeStat;
    filtered?: OperationsFilterStat;
    supervisor: OperationsNodeStat;
    retriever: OperationsNodeStat;
    reviewer: OperationsNodeStat;
    human: OperationsNodeStat;
    trace_runs: number;
    finalize_visits: number;
  };
  ai_usage: {
    month: string | null;
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    estimated_cost_cny: number;
    monthly_limit_cny: number | null;
    utilization_percent: number | null;
  };
  source_authority: {
    watched: Record<'A_official' | 'B_media' | 'C_community', number>;
    watched_total: number;
    facts: Record<'A_verified' | 'B_inferred' | 'C_unverified', number>;
    facts_total: number;
    officials: Array<{ name: string; domain: string; priority: number }>;
  };
  publish_loop: {
    counts: Record<'pending' | 'approved' | 'rejected' | 'archived', number>;
    total: number;
    recent: Array<{ panda_name: string; category: ResearchFactCategory; source_name: string; created_at: string }>;
  };
  ab_benchmark: {
    status: 'ready' | 'pending_benchmark';
    source: string | null;
    note: string;
    comparison: {
      baseline_tokens: number | null;
      optimized_tokens: number | null;
      token_savings_percent: number | null;
      baseline_cost_cny: number | null;
      optimized_cost_cny: number | null;
      cost_savings_percent: number | null;
      baseline_calls?: number | null;
      optimized_calls?: number | null;
      call_savings_percent?: number | null;
      latency_ms_baseline?: number | null;
      latency_ms_hybrid?: number | null;
      model?: string | null;
      quality_notes?: string | null;
      measured_at: string | null;
      sample_size: number | null;
    } | null;
  };
}

export interface ConflictRecheckResponse {
  card: ResearchReviewCard;
  pool_status?: SupplementalPoolStatus | null;
  recheck: {
    new_pages: number;
    new_evidences: number;
    nodes_visited: string[];
    tools_called: string[];
    search_queries: string[];
    model_tokens: number;
    termination_reason?: string | null;
    stop_reason?: string | null;
  };
}
