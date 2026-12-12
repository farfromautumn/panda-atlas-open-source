import type { DatasetScope, EvidenceTier, ExperienceRecord, GroundingCheck, MockEvidence } from './verification';

export const V6_LABEL = '候选增强（待机构试用确认）';

export interface AssistantInput {
  instruction: string;
  template?: 'concise' | 'conflict_parallel' | 'ab_evidence_only' | 'custom';
  rationale?: string;
  action?: 'recheck';
}

export interface AssistantTurn {
  id: string;
  reply: string;
  request: AssistantInput;
  reviewer: string;
  created_at: string;
  suggested_statement: string | null;
  groundingCheck: GroundingCheck | null;
  action_taken: 'suggestion' | 'recheck_queued';
  job_id: string | null;
  citations: MockEvidence[];
}

export interface TimelineEvent {
  entry_id: string;
  field_key: string;
  statement_id: string;
  fact_id: string;
  date: string | null;
  time_precision: 'day' | 'month' | 'year' | 'unknown';
  category: string;
  kind: string;
  event_text: string;
  evidence_tier: EvidenceTier;
  is_conflict: boolean;
  source_sheet: string;
  source_row_index: number;
  sources: MockEvidence[];
}

export interface Timeline {
  entity_key: string;
  entity_name: string;
  events: TimelineEvent[];
}

export interface SourceReliability {
  source_id: string;
  source_name: string;
  domain: string;
  valid_count: number;
  invalid_count: number;
  beta_score: number;
  feedback_total: number;
}

export interface WorkloadMetrics {
  reviewer_workload: {
    reviewers: Array<{
      reviewer: string;
      decision_count: number;
      pending_review_count: number;
      conflict_resolution_rate: number | null;
    }>;
    completed_review_count: number;
    pending_review_count: number;
    unassigned_pending_count: number;
    conflict_count: number;
    resolved_conflict_count: number;
  };
  pages_fetched: number;
  model_calls: number;
  model_tokens: number | null;
  avg_duration_ms: number | null;
  estimated_cost_cny: number | null;
  cost_mode: 'offline_fixture' | 'estimated' | 'unavailable';
}

export interface V6Repository {
  listAssistantTurns(runId: string, fieldKey: string): Promise<AssistantTurn[]>;
  sendAssistantInstruction(runId: string, fieldKey: string, input: AssistantInput): Promise<AssistantTurn>;
  waitForAssistantRecheck(jobId: string): Promise<void>;
  getTimeline(batchId: string, entityKey: string): Promise<Timeline>;
  getExperienceHistory(id: string, scope: DatasetScope): Promise<ExperienceRecord[]>;
  getExperienceEvidence(id: string, scope: DatasetScope): Promise<MockEvidence[]>;
  getSourceReliability(scope: DatasetScope): Promise<SourceReliability[]>;
}
