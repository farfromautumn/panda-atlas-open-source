import {
  AgentVerdict,
  AtomicFact,
  AuthSession,
  AuthUser,
  BatchMetrics,
  BatchSummary,
  CandidateDiff,
  CandidateRevisionPayload,
  ConflictVariant,
  DatasetScope,
  DecisionSubmitPayload,
  EntryField,
  EvidenceKind,
  EvidenceTier,
  ExcelMappingFieldKey,
  ExcelPreviewResult,
  ExperienceDecisionPayload,
  ExperienceErrorType,
  ExperienceProposePayload,
  ExperienceRecord,
  ExportPreviewBundle,
  GeneratedExportFile,
  GroundingCheck,
  HealthStatus,
  HistoryBatchRecord,
  HumanReviewStatus,
  MockEncyclopediaEntry,
  MockEvidence,
  NewTrustedSourceInput,
  QualityFeedbackEvent,
  QualityFeedbackSubmitPayload,
  RetrievalMode,
  RiskFlag,
  RiskLevel,
  SimulatedTaskStatus,
  SimulatedVerificationTask,
  TrustedSourceDraft,
  VerificationRun,
} from '../types/verification';
import type { AssistantTurn, SourceReliability, Timeline, WorkloadMetrics } from '../types/v6';
import { getApiBaseUrl } from './config';
import { apiUnavailableMessage } from './coldStart';
import { parseCsvOrJsonDraft } from '../mocks/mockWorkflowData';
import { sessionStore } from './sessionStore';
import { WorkbenchRepository } from './workbenchRepository';

export class ApiClientError extends Error {
  status: number;
  code: string;
  rawDetail: unknown;

  constructor(status: number, code: string, message: string, rawDetail?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.rawDetail = rawDetail;
  }
}

const ERROR_MESSAGE_MAP: Record<string, string> = {
  ai_admin_required: '只有管理员可以配置 AI 服务。',
  ai_storage_unavailable: '后端密钥存储暂未启用，请联系部署人员。',
  ai_stored_key_unreadable: '无法读取已保存的密钥，请联系部署人员或重新填写。',
  ai_model_invalid: '当前厂商不支持该模型，请重新选择。',
  ai_key_required: '请填写该厂商的 API Key。',
  ai_key_invalid: 'API Key 格式不正确，请从厂商控制台重新复制。',
  ai_settings_changed: '配置已由其他操作更新，请刷新页面。',
  ai_test_required: '请用当前厂商、模型和密钥重新测试连接，再保存。',
  ai_budget_exceeded: '本月费用额度不足。请检查用量或调整费用上限。',
  ai_provider_auth: '厂商拒绝了密钥。请确认 API Key 有效、未误用模拟密钥或专用密钥，并核对访问权限。',
  ai_provider_balance: '厂商账号余额不足，请在厂商控制台核对。',
  ai_provider_model: '厂商无法提供此模型，请确认账号已开通该模型。',
  ai_provider_bad_request: '厂商拒绝了请求参数，请确认所选模型或参数与厂商当前接口兼容。',
  ai_provider_timeout: '连接测试或模型调用超时，请稍后重试。',
  ai_provider_limit: '厂商暂时限制了请求，请检查配额或稍后重试。',
  ai_provider_response: '厂商响应无法识别，请检查模型状态。',
  ai_provider_proxy: '通过本机或环境代理连接厂商失败，请检查代理软件（HTTP/SOCKS5）状态或代理配置。',
  ai_provider_tls: '连接厂商时 TLS/SSL 证书校验失败，请检查代理证书设置或系统时间。',
  ai_provider_redirect: '厂商接口返回异常重定向，请检查代理或网络拦截设置。',
  ai_provider_connection: '无法连接厂商，请检查服务器网络。',
  ai_provider_error: '厂商服务暂时不可用，请稍后重试。',
  ai_invalid_settings: '配置格式不正确，请核对所填内容。',
  unauthorized: '未登录或登录已过期，请使用管理员、审核员或只读账号登录。',
  invalid_credentials: '用户名或密码不正确，请核对后重试。',
  forbidden: '当前身份无权执行该操作。',
  export_not_approved: '当前服务端未开启导出许可（ENCYCLOPEDIA_EXPORT_APPROVED=false）。',
  search_provider_unconfigured:
    '后端未配置动态搜索服务提供商（search_provider_unconfigured）；请改用「固定授权来源」或联系管理员配置搜索凭据。',
  entry_profile_not_configured: '后端尚未配置百科条目字段与来源剖面（entry_profile_not_configured）。',
  verification_not_configured: '后端核验模型尚未启用或未获授权（verification_not_configured）。',
  entry_type_does_not_match_profile: '导入条目类型与后端当前批准配置不一致。',
  entry_fields_do_not_match_profile: '导入字段列表与后端当前批准配置不一致。',
  job_is_not_interrupted: '该任务当前不是中断状态，无需恢复。',
  verification_strategy_has_no_checkpointer: '该核验策略未启用断点检查点，无法恢复任务。',
  verification_configuration_changed: '模型或来源配置已变更，原中断任务无法沿用旧配置恢复（409）。',
  review_conflict: '该字段已有更新的审核决定（previous_id 过期），请刷新后重试。',
  stale_review: '页面上的审核版本已过期，请刷新最新审核状态。',
  candidate_grounding_failed: '候选文案包含缺少证据支持的陈述（candidate_grounding_failed）。',
  assistant_instruction_unsupported: '当前指令无法由本地模板处理。请选择精简、冲突并列、A/B 证据、时间排序或补检。',
  assistant_evidence_unavailable: '当前字段缺少可用于此模板的 A/B 级原文证据。',
  assistant_conflict_evidence_unavailable: '存在缺少可引用原文的冲突版本，请人工复核。',
  assistant_recheck_requires_domain_batch: '当前批次不支持审核助手单条补检。',
  guest_demo_disabled: '当前工作台未启用免密演示浏览，请使用账号密码登录（外部核验请使用只读账号）。',
  viewer_read_only: '当前为只读账号（viewer），仅支持查看与导出，禁止执行修改操作。',
  search_admin_required: '只有管理员可以配置或测试搜索引擎。',
  search_invalid_settings: '搜索引擎参数格式不正确，请核对后重试。',
  search_key_required: '所选付费搜索引擎需要填写 API Key。',
  search_settings_changed: '搜索引擎配置已被其他操作更新，请刷新后重试。',
  search_provider_auth: '搜索引擎拒绝了认证凭据，请核对 API Key 是否有效。',
  search_provider_timeout: '搜索引擎连接超时，请检查网络或增加超时秒数。',
  search_provider_proxy: '通过代理连接搜索引擎失败，请检查本机代理配置。',
  search_provider_connection: '无法连接所选搜索引擎接口，请检查网络连通性。',
  search_provider_response: '搜索引擎返回了无法解析的响应格式。',
  ai_unconfigured: '尚未配置 AI 模型 API Key，请先前往「系统设置 -> AI 模型与密钥」完成配置并测试通过。',
  ai_workload_not_approved: 'AI 业务调用尚未获批准（ai_workload_not_approved），请先检查服务端配置或联系管理员。',
  unsafe_url_forbidden: '禁止添加或访问内网、回环或非公网 http/https 地址（SSRF 防护）。',
  watched_site_exists: '该关注网站 URL 已存在于白名单中。',
  watched_site_not_found: '未找到对应的关注网站记录，可能已被删除。',
  research_target_required: '请填写检索关键词 / 熊猫名称，或至少选择一个关注网站 / 填写直采网页链接。',
  version_conflict: '资料库版本已发生变更（409 version_conflict），请刷新最新版本历史后再执行回滚。',
};

function formatIsoTime(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function defaultHumanStatus(verdict: AgentVerdict): HumanReviewStatus {
  if (verdict === 'conflict') return 'needs_adjudication';
  if (verdict === 'update') return 'needs_field_review';
  if (verdict === 'insufficient') return 'unprocessed';
  return 'pending_confirm';
}

export function extractFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = header.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
  return match ? decodeURIComponent(match[1]) : fallback;
}

export function parseErrorDetail(body: unknown, status: number): { code: string; message: string } {
  const detail =
    typeof body === 'object' && body !== null && 'detail' in body
      ? (body as { detail?: unknown }).detail
      : body;

  if (typeof detail === 'string') {
    const mapped = ERROR_MESSAGE_MAP[detail];
    if (mapped) return { code: detail, message: mapped };
    if (status === 401) return { code: detail, message: ERROR_MESSAGE_MAP.unauthorized };
    if (status === 403) return { code: detail, message: `${ERROR_MESSAGE_MAP.forbidden}（${detail}）` };
    if (status === 409) return { code: detail, message: `请求冲突（409）：${detail}` };
    if (status === 422) return { code: detail, message: `参数校验失败（422）：${detail}` };
    if (status === 503) return { code: detail, message: `服务暂不可用（503）：${detail}` };
    return { code: detail, message: detail };
  }

  if (Array.isArray(detail) && detail.length > 0) {
    const summary = detail
      .map((item) => {
        if (typeof item === 'object' && item !== null) {
          const msg = (item as { msg?: string }).msg ?? '字段校验错误';
          const loc = Array.isArray((item as { loc?: unknown[] }).loc)
            ? (item as { loc: unknown[] }).loc.slice(1).join('.')
            : '';
          return loc ? `${loc}: ${msg}` : msg;
        }
        return String(item);
      })
      .join('；');
    return { code: `http_${status}`, message: `请求校验失败（${status}）：${summary}` };
  }

  return {
    code: `http_${status}`,
    message:
      status === 401
        ? ERROR_MESSAGE_MAP.unauthorized
        : status === 403
          ? ERROR_MESSAGE_MAP.forbidden
          : status === 409
            ? '操作冲突（409），请刷新当前数据后重试。'
            : `服务端请求失败（HTTP ${status}）。`,
  };
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit & { skipAuthRedirect?: boolean } = {},
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const { accessToken } = sessionStore.getSnapshot().auth;
  const headers = new Headers(init.headers ?? {});

  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }
  if (!(init.body instanceof FormData) && init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
    });
  } catch (err) {
    throw new ApiClientError(
      0,
      'network_unreachable',
      apiUnavailableMessage(baseUrl),
      err,
    );
  }

  if (!response.ok) {
    let parsedBody: unknown = null;
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
    const { code, message } = parseErrorDetail(parsedBody, response.status);
    const upstreamStatus = response.headers.get('X-AI-Upstream-Status');
    const finalMessage =
      upstreamStatus && /^\d{3}$/.test(upstreamStatus) && code.startsWith('ai_provider_')
        ? `${message}（上游 HTTP ${upstreamStatus}）`
        : message;
    if (response.status === 401 && !init.skipAuthRedirect) {
      sessionStore.handleUnauthorized(finalMessage);
    }
    throw new ApiClientError(response.status, code, finalMessage, parsedBody);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

/* ---- Backend Raw Shapes & Mappers ---- */

interface BackendEvidenceRaw {
  id: string;
  source_key: string;
  source_name: string;
  source_url: string;
  published_on: string | null;
  retrieved_at: string;
  document_sha256: string;
  excerpt: string;
  value: string;
  evidence_kind?: EvidenceKind;
  evidence_tier?: EvidenceTier;
}

interface BackendFieldResultRaw {
  key: string;
  label: string;
  original_value: string | null;
  verdict: AgentVerdict;
  evidence: BackendEvidenceRaw[];
  review_note: string;
  evidence_tier?: EvidenceTier;
  change_status?: AgentVerdict | null;
  review_status?: AtomicFact['reviewStatus'];
  risk_level?: RiskLevel;
  risk_flags?: RiskFlag[];
  atomic_facts?: Array<{
    id: string;
    kind: AtomicFact['kind'];
    original: string;
    subject: string;
    value?: string | null;
    fact_date?: string | null;
    location?: string | null;
    current?: boolean;
    evidence_ids?: string[];
    evidence_tier?: EvidenceTier;
    change_status?: AgentVerdict;
    review_status?: AtomicFact['reviewStatus'];
    risk_level?: RiskLevel;
    risk_flags?: RiskFlag[];
    conflict_variants?: Array<{ value: string; statement: string; evidence_ids: string[] }>;
    missing_reason?: string | null;
  }>;
  conflict_variants?: Array<{ value: string; statement: string; evidence_ids: string[] }>;
  candidate_statement?: string | null;
  candidate_diff?: {
    original: string;
    revised: string;
    changes: Array<Record<string, string>>;
  } | null;
  candidate_grounding_check?: {
    passed: boolean;
    unsupported_clauses?: string[];
  } | null;
}

interface BackendReviewRaw {
  id: string;
  run_id: string;
  field_key: string;
  outcome: 'accepted' | 'rejected' | 'deferred' | 'reset' | 'needs_recheck';
  reviewer: string;
  rationale: string;
  evidence_id?: string | null;
  previous_id?: string | null;
  chosen_value?: string | null;
  decided_at: string;
}

interface BackendRunDetailRaw {
  id: string;
  number: number;
  job_id: string;
  entry_id: string;
  created_at: string;
  source_kind: 'live' | 'test_fixture';
  model_calls: number;
  source_errors: Record<string, string>;
  fields: BackendFieldResultRaw[];
  review_history: BackendReviewRaw[];
  termination_reason?: string | null;
  model_tokens?: number | null;
  applied_experiences?: string[];
  retrieval_mode?: RetrievalMode;
  elapsed_seconds?: number | null;
  estimated_cost?: number | null;
}

interface BackendEntryRaw {
  id: string;
  batch_id: string;
  code: string;
  name: string;
  fields: Record<string, string | null>;
  source_row_index?: number | null;
  entity_key?: string | null;
}

interface BackendBatchRaw {
  id: string;
  title: string;
  entry_type: string;
  created_at: string;
  entries: BackendEntryRaw[];
  dataset_scope?: DatasetScope;
  is_mock_sample?: boolean;
}

interface BackendEntryDetailRaw extends BackendEntryRaw {
  runs: BackendRunDetailRaw[];
}

interface BackendJobRaw {
  id: string;
  batch_id: string;
  status: SimulatedTaskStatus;
  source_kind: 'live' | 'test_fixture';
  total: number;
  completed: number;
  created_at: string;
  finished_at: string | null;
  error: string | null;
  retrieval_mode?: RetrievalMode;
  source_errors?: Record<string, string>;
}

interface BackendExperienceRaw {
  id: string;
  version: number;
  status: ExperienceRecord['status'];
  origin: { run_id: string; field_key: string; review_id: string };
  proposal: {
    evidence_ids: string[];
    error_type: ExperienceErrorType;
    scenario: string;
    correction: string;
    rule: string;
    keywords: string[];
    proposed_by: 'human' | 'model';
  };
  decision?: ExperienceRecord['decision'];
  created_at: string;
}

type BackendAssistantTurn = Omit<AssistantTurn, 'citations' | 'groundingCheck'> & {
  citations: BackendEvidenceRaw[];
  grounding_check: BackendFieldResultRaw['candidate_grounding_check'];
};
type BackendTimeline = Omit<Timeline, 'events'> & {
  events: Array<Omit<Timeline['events'][number], 'sources'> & { sources: BackendEvidenceRaw[] }>;
};

function mapExperience(item: BackendExperienceRaw): ExperienceRecord {
  return {
    id: item.id,
    version: item.version,
    status: item.status,
    runId: item.origin.run_id,
    fieldKey: item.origin.field_key,
    reviewId: item.origin.review_id,
    evidenceIds: item.proposal.evidence_ids,
    errorType: item.proposal.error_type,
    scenario: item.proposal.scenario,
    correction: item.proposal.correction,
    rule: item.proposal.rule,
    keywords: item.proposal.keywords,
    proposedBy: item.proposal.proposed_by,
    createdAt: formatIsoTime(item.created_at),
    decision: item.decision ?? null,
  };
}

function mapAssistantTurn({ citations, grounding_check, ...turn }: BackendAssistantTurn): AssistantTurn {
  return {
    ...turn,
    groundingCheck: mapGroundingCheck(grounding_check),
    citations: citations.map((item, index) => mapEvidenceRaw(item, index, 'unchanged')),
  };
}

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function mapEvidenceRaw(
  ev: BackendEvidenceRaw,
  index: number,
  verdict: AgentVerdict,
): MockEvidence {
  const letter = LETTERS[index] ?? String(index + 1);
  return {
    id: ev.id,
    versionLabel: verdict === 'conflict' ? `版本 ${letter}` : `来源证据 ${letter}`,
    candidateValue: ev.value,
    sourceName: ev.source_name,
    shortSourceLabel: ev.source_key,
    excerpt: ev.excerpt,
    demoUrl: ev.source_url,
    publishedDate: ev.published_on ?? '',
    retrievedDate: formatIsoTime(ev.retrieved_at).split(' ')[0] || ev.retrieved_at,
    retrievedAt: ev.retrieved_at,
    evidenceKind: ev.evidence_kind ?? 'fetched_evidence',
    evidenceTier: ev.evidence_tier,
    documentSha256: ev.document_sha256,
    sourceKey: ev.source_key,
  };
}

function mapConflictVariants(
  raw: Array<{ value: string; statement: string; evidence_ids: string[] }> | undefined,
): ConflictVariant[] {
  if (!raw) return [];
  return raw.map((item) => ({
    value: item.value,
    statement: item.statement,
    evidenceIds: item.evidence_ids ?? [],
  }));
}

function mapAtomicFacts(raw: BackendFieldResultRaw['atomic_facts']): AtomicFact[] {
  if (!raw) return [];
  return raw.map((af) => ({
    id: af.id,
    kind: af.kind,
    original: af.original,
    subject: af.subject,
    value: af.value ?? null,
    factDate: af.fact_date ?? null,
    location: af.location ?? null,
    current: af.current,
    evidenceIds: af.evidence_ids ?? [],
    evidenceTier: af.evidence_tier ?? 'C_unverified',
    changeStatus: af.change_status ?? 'insufficient',
    reviewStatus: af.review_status ?? 'pending',
    riskLevel: af.risk_level ?? 'low',
    riskFlags: af.risk_flags ?? [],
    conflictVariants: mapConflictVariants(af.conflict_variants),
    missingReason: af.missing_reason ?? null,
  }));
}

function mapCandidateDiff(raw: BackendFieldResultRaw['candidate_diff']): CandidateDiff | null {
  if (!raw) return null;
  return {
    original: raw.original,
    revised: raw.revised,
    changes: (raw.changes ?? []).map((c) => ({
      op: c.op,
      type: c.type,
      text: c.text,
      from: c.from,
      to: c.to,
    })),
  };
}

function mapGroundingCheck(
  raw: BackendFieldResultRaw['candidate_grounding_check'],
): GroundingCheck | null {
  if (!raw) return null;
  return {
    passed: Boolean(raw.passed),
    unsupportedClauses: raw.unsupported_clauses ?? [],
  };
}

function mapEntryDetail(
  detail: BackendEntryDetailRaw,
  batch: BackendBatchRaw,
): MockEncyclopediaEntry {
  const latestRun = detail.runs[0];
  let fields: EntryField[] = [];

  if (latestRun) {
    fields = latestRun.fields.map((fr) => {
      const matchingReviews = latestRun.review_history.filter((r) => r.field_key === fr.key);
      const lastReview = matchingReviews[matchingReviews.length - 1];
      const latestReviewId = lastReview ? lastReview.id : null;

      const storedStatus = latestRun.retrieval_mode && fr.review_status
        ? fr.review_status : lastReview?.outcome;
      const reviewStatus = !storedStatus || storedStatus === 'pending' || storedStatus === 'reset'
        ? defaultHumanStatus(fr.verdict) : storedStatus;
      const decision: EntryField['decision'] = lastReview && lastReview.outcome === reviewStatus ? {
        outcome: lastReview.outcome,
        chosenValue: lastReview.chosen_value ?? undefined,
        chosenEvidenceId: lastReview.evidence_id ?? undefined,
        rationale: lastReview.rationale,
        decidedAt: formatIsoTime(lastReview.decided_at),
        reviewer: lastReview.reviewer,
      } : undefined;

      const distinctValues = Array.from(new Set(fr.evidence.map((e) => e.value)));
      const candidateDisplay =
        fr.verdict === 'insufficient'
          ? '证据不足'
          : distinctValues.length > 0
            ? distinctValues.join(' / ')
            : fr.original_value ?? '未记录';

      return {
        id: `${detail.id}:${fr.key}`,
        key: fr.key,
        label: fr.label,
        originalValue: fr.original_value ?? '未记录',
        candidateDisplay,
        agentVerdict: fr.verdict,
        reviewStatus,
        reviewAgentComment: fr.review_note,
        evidences: fr.evidence.map((ev, idx) => mapEvidenceRaw(ev, idx, fr.verdict)),
        decision,
        evidenceTier: fr.evidence_tier ?? 'C_unverified',
        changeStatus: fr.change_status ?? fr.verdict,
        riskLevel: fr.risk_level ?? 'low',
        riskFlags: fr.risk_flags ?? [],
        atomicFacts: mapAtomicFacts(fr.atomic_facts),
        conflictVariants: mapConflictVariants(fr.conflict_variants),
        candidateStatement: fr.candidate_statement ?? null,
        candidateDiff: mapCandidateDiff(fr.candidate_diff),
        candidateGroundingCheck: mapGroundingCheck(fr.candidate_grounding_check),
        latestReviewId,
      };
    });
  } else {
    fields = Object.entries(detail.fields).map(([key, val]) => ({
      id: `${detail.id}:${key}`,
      key,
      label: key,
      originalValue: val ?? '未记录',
      candidateDisplay: '待核验',
      agentVerdict: 'insufficient',
      reviewStatus: 'unprocessed',
      reviewAgentComment: '尚未执行首次核验运行。',
      evidences: [],
      evidenceTier: 'C_unverified',
      riskLevel: 'low',
      riskFlags: [],
    }));
  }

  const runs: VerificationRun[] = detail.runs.map((r) => {
    const conflicts = r.fields.filter((f) => f.verdict === 'conflict').length;
    const updates = r.fields.filter((f) => f.verdict === 'update').length;
    const insufficient = r.fields.filter((f) => f.verdict === 'insufficient').length;
    const unchanged = r.fields.filter((f) => f.verdict === 'unchanged').length;
    const sourceErrCount = Object.keys(r.source_errors ?? {}).length;

    return {
      id: r.id,
      runNumber: r.number,
      timestamp: formatIsoTime(r.created_at),
      summary: `复核 ${r.fields.length} 字段（${conflicts} 冲突、${updates} 更新、${insufficient} 待核实、${unchanged} 无变化）`,
      details:
        r.termination_reason === 'uncertain_model_call'
          ? '存在不确定模型调用，已按保守口径保留已验证证据。'
          : sourceErrCount > 0
            ? `来源抓取异常 ${sourceErrCount} 项，详见来源错误提示。`
            : '已完成结构化查证与审核检查。',
      agentNote:
        r.applied_experiences && r.applied_experiences.length > 0
          ? `已应用经验规则：${r.applied_experiences.join(', ')}`
          : `检索模式：${r.retrieval_mode ?? 'fixed_sources'}`,
      sourceKind: r.source_kind,
      sourceErrors: r.source_errors,
      terminationReason: r.termination_reason,
      modelTokens: r.model_tokens ?? null,
      retrievalMode: r.retrieval_mode,
      elapsedSeconds: r.elapsed_seconds ?? null,
      appliedExperiences: r.applied_experiences,
      fieldEvidence: Object.fromEntries(r.fields.map((field) => [
        field.key, field.evidence.map((item, index) => mapEvidenceRaw(item, index, field.verdict)),
      ])),
    };
  });

  const latestReviewer =
    latestRun?.review_history[latestRun.review_history.length - 1]?.reviewer ??
    sessionStore.getSnapshot().auth.user?.display_name ??
    '待分配评审员';

  return {
    id: detail.id,
    code: detail.code,
    name: detail.name,
    entityType: batch.entry_type,
    batchId: batch.id,
    reviewer: latestReviewer,
    isDemo: Boolean(batch.is_mock_sample || batch.dataset_scope === 'public_demo'),
    datasetScope: batch.dataset_scope ?? 'institution_official',
    sourceRowIndex: detail.source_row_index ?? undefined,
    entityKey: detail.entity_key ?? undefined,
    latestRunId: latestRun?.id,
    isMockSample: batch.is_mock_sample,
    fields,
    runs,
  };
}

function mapJobToTask(job: BackendJobRaw, batchTitle: string): SimulatedVerificationTask {
  const sourceErrors = job.source_errors ?? {};
  const failureItems = Object.entries(sourceErrors).map(([sourceKey, errMsg], idx) => ({
    id: `err-${job.id}-${idx + 1}`,
    entryCode: sourceKey,
    entryName: '来源或条目异常',
    reason: errMsg,
    suggestion:
      job.status === 'interrupted'
        ? '可点击「恢复中断任务」以原配置继续执行未完成条目。'
        : '检查来源网络可达性、配置状态或触发单条重核。',
    retryable: job.status === 'interrupted',
  }));

  return {
    id: job.id,
    jobId: job.id,
    batchCode: job.batch_id,
    title: batchTitle || `核验任务 ${job.id}`,
    entityTypeLabel: job.source_kind === 'test_fixture' ? '测试夹具运行' : '实时来源核验',
    sourceFileName: `batch_${job.batch_id}`,
    selectedFields: [],
    enabledSources: [],
    totalEntries: job.total,
    processedEntries: job.completed,
    failedEntries: failureItems.length || (job.error ? 1 : 0),
    status: job.status,
    createdAt: formatIsoTime(job.created_at),
    updatedAt: formatIsoTime(job.finished_at ?? job.created_at),
    failureItems,
    sourceErrors,
    retrievalMode: job.retrieval_mode,
    errorCode: job.error,
    isSimulated: false,
  };
}

function splitFieldIdentifier(
  entryId: string,
  fieldIdOrKey: string,
): { fieldKey: string } {
  const prefix = `${entryId}:`;
  return {
    fieldKey: fieldIdOrKey.startsWith(prefix)
      ? fieldIdOrKey.slice(prefix.length)
      : fieldIdOrKey,
  };
}

export function createHttpWorkbenchRepository(): WorkbenchRepository {
  let cachedBatches: BackendBatchRaw[] = [];
  let cachedEntries: MockEncyclopediaEntry[] = [];
  let guestLogin: Promise<AuthSession> | null = null;
  let demoJudgeLogin: Promise<void> | null = null;

  function mapActor(actor: Pick<AuthUser, 'username' | 'role'>): AuthUser {
    const roleLabelMap: Record<string, string> = {
      admin: `${actor.username}`,
      reviewer: `${actor.username}`,
      viewer: `${actor.username}`,
      guest_demo: '只读账号',
    };
    const demoBrowse = actor.role === 'viewer' && actor.username === 'demo';
    return {
      ...actor,
      display_name: demoBrowse ? '演示浏览 · 只读' : roleLabelMap[actor.role] ?? actor.username,
      allowed_scopes: ['institution_official'],
    };
  }

  async function ensureDemoJudgeSession(): Promise<void> {
    const current = sessionStore.getSnapshot().auth;
    if (current.accessToken || current.user) return;
    if (demoJudgeLogin) return demoJudgeLogin;
    demoJudgeLogin = (async () => {
      try {
        const me = mapActor(await apiRequest<AuthUser>('/api/v1/auth/me', { skipAuthRedirect: true }));
        const latest = sessionStore.getSnapshot().auth;
        if (!latest.accessToken && !latest.user) {
          sessionStore.setAuthSession(null, me);
        }
      } catch {
        // Judge identity is best-effort: the workspace still renders its login gate.
      } finally {
        demoJudgeLogin = null;
      }
    })();
    return demoJudgeLogin;
  }

  async function resolveCurrentUser(): Promise<AuthSession> {
    const { accessToken } = sessionStore.getSnapshot().auth;
    try {
      const me = mapActor(await apiRequest<AuthUser>('/api/v1/auth/me', { skipAuthRedirect: true }));
      sessionStore.setAuthSession(accessToken, me);
      return { accessToken, user: me };
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        sessionStore.clearAuthSession();
        if (accessToken) {
          try {
            const me = mapActor(
              await apiRequest<AuthUser>('/api/v1/auth/me', { skipAuthRedirect: true }),
            );
            sessionStore.setAuthSession(null, me);
            return { accessToken: null, user: me };
          } catch {
            return { accessToken: null, user: null };
          }
        }
        return { accessToken: null, user: null };
      }
      return { accessToken, user: sessionStore.getSnapshot().auth.user };
    }
  }

  async function waitForJob(job: BackendJobRaw): Promise<void> {
    for (let attempt = 0; job.status === 'queued' || job.status === 'running'; attempt += 1) {
      if (attempt === 120) {
        throw new ApiClientError(408, 'job_pending', '核验仍在运行，请在任务页查看进度。');
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
      job = await apiRequest<BackendJobRaw>(`/api/v1/jobs/${job.id}`);
    }
    if (job.status !== 'completed') {
      throw new ApiClientError(409, 'job_incomplete', job.error ?? '核验未完成，请查看任务页。');
    }
  }

  async function fetchBatches(scope?: DatasetScope): Promise<BackendBatchRaw[]> {
    const activeScope = scope ?? sessionStore.getSnapshot().datasetScope;
    const query = activeScope ? `?dataset_scope=${encodeURIComponent(activeScope)}` : '';
    const rawList = await apiRequest<BackendBatchRaw[]>(`/api/v1/batches${query}`);
    const filtered = rawList.filter((b) =>
      b.dataset_scope ? b.dataset_scope === activeScope : true,
    );
    cachedBatches = filtered;
    return filtered;
  }

  async function selectBatch(scope?: DatasetScope, batchId?: string): Promise<BackendBatchRaw | null> {
    const list = await fetchBatches(scope);
    return (batchId ? list.find((batch) => batch.id === batchId) : list[0]) ?? null;
  }

  function assistantPath(runId: string, fieldKey: string) {
    return `/api/v1/runs/${encodeURIComponent(runId)}/fields/${encodeURIComponent(fieldKey)}/assistant`;
  }

  return {
    v6: {
      async listAssistantTurns(runId, fieldKey) {
        const result = await apiRequest<BackendAssistantTurn[]>(assistantPath(runId, fieldKey));
        return result.map(mapAssistantTurn);
      },
      async sendAssistantInstruction(runId, fieldKey, input) {
        const result = await apiRequest<BackendAssistantTurn>(assistantPath(runId, fieldKey), {
          method: 'POST',
          body: JSON.stringify(input),
        });
        return mapAssistantTurn(result);
      },
      async waitForAssistantRecheck(jobId) {
        await waitForJob(await apiRequest<BackendJobRaw>(`/api/v1/jobs/${encodeURIComponent(jobId)}`));
      },
      async getTimeline(batchId, entityKey) {
        const result = await apiRequest<BackendTimeline>(
          `/api/v1/batches/${encodeURIComponent(batchId)}/entities/${encodeURIComponent(entityKey)}/timeline`,
        );
        return {
          ...result,
          events: result.events.map((event) => ({
            ...event,
            sources: event.sources.map((source, index) => mapEvidenceRaw(source, index, 'unchanged')),
          })),
        };
      },
      async getExperienceHistory(id, scope) {
        const items = await apiRequest<BackendExperienceRaw[]>(`/api/v1/experiences/${encodeURIComponent(id)}?dataset_scope=${scope}`);
        return items.map(mapExperience);
      },
      async getExperienceEvidence(id, scope) {
        const items = await apiRequest<BackendEvidenceRaw[]>(`/api/v1/experiences/${encodeURIComponent(id)}/evidence?dataset_scope=${scope}`);
        return items.map((item, index) => mapEvidenceRaw(item, index, 'unchanged'));
      },
      getSourceReliability(scope) {
        return apiRequest<SourceReliability[]>(`/api/v1/sources/reliability?dataset_scope=${scope}`);
      },
    },

    async checkHealth(): Promise<HealthStatus> {
      try {
        const res = await apiRequest<{
          ready?: boolean;
          profile_configured?: boolean;
          verification_mode?: 'live' | 'test_fixture' | 'disabled';
          export_enabled?: boolean;
          auth_enabled?: boolean;
          demo_open_readonly?: boolean;
          demo_full_experience?: boolean;
          demo_collection_enabled?: boolean;
          mirror_read_only?: boolean;
          ai_service_status?: HealthStatus['aiServiceStatus'];
          intake_demo_enabled?: boolean;
          retrieval_modes?: RetrievalMode[];
          search_provider_configured?: boolean;
          excel_export_enabled?: boolean;
          tier_rule_status?: HealthStatus['tierRuleStatus'];
          workspace_mode?: HealthStatus['workspaceMode'];
          guest_demo_enabled?: boolean;
          active_research_enabled?: boolean;
          search_provider?: HealthStatus['searchProvider'];
        }>('/health', { skipAuthRedirect: true });
        const status: HealthStatus = {
          reachable: true,
          ready: Boolean(res.ready ?? true),
          profileConfigured: Boolean(res.profile_configured),
          verificationMode: res.verification_mode ?? 'disabled',
          exportEnabled: Boolean(res.export_enabled),
          authEnabled: res.auth_enabled,
          demoOpenReadonly: res.demo_open_readonly,
          demoFullExperience: res.demo_full_experience,
          demoCollectionEnabled: res.demo_collection_enabled,
          mirrorReadOnly: res.mirror_read_only,
          retrievalModes: res.retrieval_modes,
          aiServiceStatus: res.ai_service_status,
          intakeDemoEnabled: res.intake_demo_enabled,
          searchProviderConfigured: res.search_provider_configured,
          excelExportEnabled: res.excel_export_enabled,
          tierRuleStatus: res.tier_rule_status,
          workspaceMode: res.workspace_mode,
          guestDemoEnabled: res.guest_demo_enabled,
          activeResearchEnabled: res.active_research_enabled,
          searchProvider: res.search_provider,
        };
        sessionStore.setHealth(status);
        if (status.demoFullExperience) {
          await ensureDemoJudgeSession();
        }
        return status;
      } catch (err) {
        const status: HealthStatus = {
          reachable: false,
          ready: false,
          profileConfigured: false,
          verificationMode: 'disabled',
          exportEnabled: false,
          errorMessage: err instanceof Error ? err.message : apiUnavailableMessage(),
        };
        sessionStore.setHealth(status);
        return status;
      }
    },

    async login(username: string, password: string): Promise<AuthSession> {
      const res = await apiRequest<{
        access_token: string;
        user: AuthUser;
      }>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
        skipAuthRedirect: true,
      });
      const user = mapActor(res.user);
      sessionStore.setAuthSession(res.access_token, user);
      return { accessToken: res.access_token, user };
    },

    async loginAsGuestDemo(): Promise<AuthSession> {
      if (!guestLogin) {
        const startingAuth = sessionStore.getSnapshot().auth;
        guestLogin = apiRequest<{ access_token: string; user: AuthUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ role: 'guest_demo' }),
          skipAuthRedirect: true,
        }).then((res) => {
          const user = mapActor(res.user);
          const current = sessionStore.getSnapshot();
          if (current.dataMode === 'api' && current.auth === startingAuth) {
            sessionStore.setAuthSession(res.access_token, user);
          }
          return { accessToken: res.access_token, user };
        }).finally(() => { guestLogin = null; });
      }
      return guestLogin;
    },

    async logout(): Promise<void> {
      const { accessToken } = sessionStore.getSnapshot().auth;
      if (accessToken) {
        try {
          await apiRequest<void>('/api/v1/auth/logout', {
            method: 'POST',
            skipAuthRedirect: true,
          });
        } catch {
          // Always clear local session even if logout call fails
        }
      }
      sessionStore.clearAuthSession();
      await resolveCurrentUser().catch(() => undefined);
    },

    async getCurrentUser(): Promise<AuthSession> {
      return resolveCurrentUser();
    },

    async getBatchSummary(scope, batchId): Promise<BatchSummary> {
      const batch = await selectBatch(scope, batchId);
      if (!batch) {
        return {
          batchCode: '暂无批次',
          title: '当前工作区暂无批次',
          totalEntries: 0,
          archivedConfirmedCount: 0,
          entityTypeLabel: '待配置条目类型',
          lastUpdated: '—',
          volunteerNames: sessionStore.getSnapshot().auth.user?.display_name ?? '未登录',
          datasetScope: scope ?? sessionStore.getSnapshot().datasetScope,
          isMockSample: false,
        };
      }
      return {
        id: batch.id,
        batchCode: batch.id,
        title: batch.title,
        totalEntries: batch.entries.length,
        archivedConfirmedCount: 0,
        entityTypeLabel: batch.entry_type,
        lastUpdated: formatIsoTime(batch.created_at),
        volunteerNames: sessionStore.getSnapshot().auth.user?.display_name ?? '评审员',
        datasetScope: batch.dataset_scope ?? 'institution_official',
        isMockSample: Boolean(batch.is_mock_sample),
      };
    },

    async listEntries(scope, batchId): Promise<MockEncyclopediaEntry[]> {
      const batch = await selectBatch(scope, batchId);
      if (!batch) {
        cachedEntries = [];
        return [];
      }
      const details = await Promise.all(
        batch.entries.map((entry) => apiRequest<BackendEntryDetailRaw>(`/api/v1/entries/${entry.id}`)),
      );
      cachedEntries = details.map((d) => mapEntryDetail(d, batch));
      return cachedEntries;
    },

    async getEntryDetail(entryId): Promise<MockEncyclopediaEntry | null> {
      const detail = await apiRequest<BackendEntryDetailRaw>(`/api/v1/entries/${entryId}`);
      const batch =
        cachedBatches.find((b) => b.id === detail.batch_id) ??
        (await apiRequest<BackendBatchRaw>(`/api/v1/batches/${detail.batch_id}`));
      return mapEntryDetail(detail, batch);
    },

    async batchConfirmUnchanged(entryId, fieldIdsOrKeys, options): Promise<MockEncyclopediaEntry[]> {
      const entry =
        cachedEntries.find((e) => e.id === entryId) ?? (await this.getEntryDetail(entryId));
      const runId = options?.runId ?? entry?.latestRunId;
      if (!runId) {
        throw new ApiClientError(409, 'missing_run', '当前条目尚未生成核验版本，无法确认字段。');
      }
      const reviewer =
        options?.reviewer ?? sessionStore.getSnapshot().auth.user?.display_name ?? '评审员';
      const fieldKeys = fieldIdsOrKeys.map((k) => splitFieldIdentifier(entryId, k).fieldKey);

      await apiRequest<BackendReviewRaw[]>(`/api/v1/runs/${runId}/confirm-unchanged`, {
        method: 'POST',
        body: JSON.stringify({
          field_keys: fieldKeys,
          reviewer,
          rationale: options?.rationale || '批量确认无变化字段，与来源一致。',
        }),
      });

      const refreshed = await this.getEntryDetail(entryId);
      if (refreshed) {
        cachedEntries = cachedEntries.map((e) => (e.id === entryId ? refreshed : e));
      }
      return cachedEntries;
    },

    async submitFieldDecision(entryId, fieldIdOrKey, payload: DecisionSubmitPayload, options) {
      const entry =
        cachedEntries.find((e) => e.id === entryId) ?? (await this.getEntryDetail(entryId));
      const field = entry?.fields.find(
        (f) => f.id === fieldIdOrKey || f.key === fieldIdOrKey,
      );
      const runId = options?.runId ?? entry?.latestRunId;
      if (!runId) {
        throw new ApiClientError(409, 'missing_run', '当前条目尚未生成核验版本，请先执行核验。');
      }
      const fieldKey = field?.key ?? splitFieldIdentifier(entryId, fieldIdOrKey).fieldKey;
      const reviewer =
        payload.reviewer ?? sessionStore.getSnapshot().auth.user?.display_name ?? '评审员';

      await apiRequest<BackendReviewRaw>(`/api/v1/runs/${runId}/fields/${fieldKey}/reviews`, {
        method: 'POST',
        body: JSON.stringify({
          outcome: payload.outcome,
          reviewer,
          rationale: payload.rationale,
          evidence_id: payload.chosenEvidenceId ?? null,
          chosen_fact_value: payload.outcome === 'accepted' && field?.conflictVariants?.length
            ? payload.chosenValue : undefined,
          previous_id: payload.previousId ?? field?.latestReviewId ?? null,
        }),
      });

      const refreshed = await this.getEntryDetail(entryId);
      if (refreshed) {
        cachedEntries = cachedEntries.map((e) => (e.id === entryId ? refreshed : e));
      }
      return cachedEntries;
    },

    async submitCandidateRevision(entryId, fieldIdOrKey, payload: CandidateRevisionPayload, options) {
      const entry =
        cachedEntries.find((e) => e.id === entryId) ?? (await this.getEntryDetail(entryId));
      const field = entry?.fields.find(
        (f) => f.id === fieldIdOrKey || f.key === fieldIdOrKey,
      );
      const runId = options?.runId ?? entry?.latestRunId;
      if (!runId) {
        throw new ApiClientError(409, 'missing_run', '当前条目尚未生成核验版本。');
      }
      const fieldKey = field?.key ?? splitFieldIdentifier(entryId, fieldIdOrKey).fieldKey;

      const event = await apiRequest<{ job_id?: string | null }>(`/api/v1/runs/${runId}/fields/${fieldKey}/candidate-revision`, {
        method: 'POST',
        body: JSON.stringify({
          candidate_statement: payload.action === 'save_edit' ? payload.revisedStatement : undefined,
          reviewer: payload.reviewer,
          rationale: payload.rationale,
          action: payload.action,
        }),
      });
      if (event.job_id) await waitForJob(await apiRequest<BackendJobRaw>(`/api/v1/jobs/${event.job_id}`));

      const refreshed = await this.getEntryDetail(entryId);
      if (refreshed) {
        cachedEntries = cachedEntries.map((e) => (e.id === entryId ? refreshed : e));
      }
      return cachedEntries;
    },

    async triggerReverifyEntry(entryId, options) {
      const job = await apiRequest<BackendJobRaw>(`/api/v1/entries/${entryId}/verify`, {
        method: 'POST',
        body: options
          ? JSON.stringify({
              retrieval_mode: options.retrievalMode,
            })
          : undefined,
      });
      await waitForJob(job);

      const refreshed = await this.getEntryDetail(entryId);
      if (refreshed) {
        cachedEntries = cachedEntries.map((e) => (e.id === entryId ? refreshed : e));
      }
      return cachedEntries;
    },

    async listEvidenceFeedback(runId, fieldKey, evidenceId): Promise<QualityFeedbackEvent[]> {
      const raw = await apiRequest<
        Array<{
          id: string;
          evidence_id: string;
          quality: QualityFeedbackEvent['quality'];
          reviewer: string;
          rationale: string;
          revokes_id?: string | null;
          origin?: { review_id?: string };
          created_at: string;
        }>
      >(`/api/v1/runs/${runId}/fields/${fieldKey}/evidence/${evidenceId}/feedback`);

      return raw.map((q) => ({
        id: q.id,
        evidenceId: q.evidence_id,
        quality: q.quality,
        reviewer: q.reviewer,
        rationale: q.rationale,
        revokesId: q.revokes_id ?? null,
        reviewId: q.origin?.review_id,
        createdAt: formatIsoTime(q.created_at),
      }));
    },

    async submitEvidenceFeedback(
      runId,
      fieldKey,
      evidenceId,
      payload: QualityFeedbackSubmitPayload,
    ): Promise<QualityFeedbackEvent> {
      const raw = await apiRequest<{
        id: string;
        evidence_id: string;
        quality: QualityFeedbackEvent['quality'];
        reviewer: string;
        rationale: string;
        revokes_id?: string | null;
        origin?: { review_id?: string };
        created_at: string;
      }>(`/api/v1/runs/${runId}/fields/${fieldKey}/evidence/${evidenceId}/feedback`, {
        method: 'POST',
        body: JSON.stringify({
          quality: payload.quality,
          review_id: payload.reviewId,
          reviewer: payload.reviewer,
          rationale: payload.rationale,
          request_id: payload.requestId,
        }),
      });
      return {
        id: raw.id,
        evidenceId: raw.evidence_id,
        quality: raw.quality,
        reviewer: raw.reviewer,
        rationale: raw.rationale,
        revokesId: raw.revokes_id ?? null,
        reviewId: raw.origin?.review_id ?? payload.reviewId,
        createdAt: formatIsoTime(raw.created_at),
      };
    },

    async revokeEvidenceFeedback(feedbackId, reviewer, rationale): Promise<QualityFeedbackEvent> {
      const raw = await apiRequest<{
        id: string;
        evidence_id: string;
        quality: QualityFeedbackEvent['quality'];
        reviewer: string;
        rationale: string;
        revokes_id?: string | null;
        created_at: string;
      }>(`/api/v1/evidence-feedback/${feedbackId}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reviewer, rationale }),
      });
      return {
        id: raw.id,
        evidenceId: raw.evidence_id,
        quality: raw.quality,
        reviewer: raw.reviewer,
        rationale: raw.rationale,
        revokesId: raw.revokes_id ?? null,
        createdAt: formatIsoTime(raw.created_at),
      };
    },

    async listExperiences(): Promise<ExperienceRecord[]> {
      const scope = sessionStore.getSnapshot().datasetScope;
      const items = await apiRequest<BackendExperienceRaw[]>(`/api/v1/experiences?dataset_scope=${scope}`);
      return items.map(mapExperience);
    },

    async proposeExperience(payload: ExperienceProposePayload): Promise<ExperienceRecord> {
      const item = await apiRequest<{
        id: string;
        version: number;
        status: ExperienceRecord['status'];
        origin: { run_id: string; field_key: string; review_id: string };
        proposal: {
          evidence_ids: string[];
          error_type: ExperienceErrorType;
          scenario: string;
          correction: string;
          rule: string;
          keywords: string[];
          proposed_by: 'human' | 'model';
        };
        created_at: string;
      }>('/api/v1/experiences', {
        method: 'POST',
        body: JSON.stringify({
          run_id: payload.runId,
          field_key: payload.fieldKey,
          review_id: payload.reviewId,
          evidence_ids: payload.evidenceIds,
          error_type: payload.errorType,
          scenario: payload.scenario,
          correction: payload.correction,
          rule: payload.rule,
          keywords: payload.keywords,
          proposed_by: payload.proposedBy ?? 'human',
        }),
      });
      return {
        id: item.id,
        version: item.version,
        status: item.status,
        runId: item.origin.run_id,
        fieldKey: item.origin.field_key,
        reviewId: item.origin.review_id,
        evidenceIds: item.proposal.evidence_ids,
        errorType: item.proposal.error_type,
        scenario: item.proposal.scenario,
        correction: item.proposal.correction,
        rule: item.proposal.rule,
        keywords: item.proposal.keywords,
        proposedBy: item.proposal.proposed_by,
        createdAt: formatIsoTime(item.created_at),
        decision: null,
      };
    },

    async decideExperience(
      experienceId: string,
      payload: ExperienceDecisionPayload,
    ): Promise<ExperienceRecord> {
      const item = await apiRequest<{
        id: string;
        version: number;
        status: ExperienceRecord['status'];
        origin: { run_id: string; field_key: string; review_id: string };
        proposal: {
          evidence_ids: string[];
          error_type: ExperienceErrorType;
          scenario: string;
          correction: string;
          rule: string;
          keywords: string[];
          proposed_by: 'human' | 'model';
        };
        decision?: {
          outcome: 'confirmed' | 'revoked';
          reviewer: string;
          rationale: string;
        } | null;
        created_at: string;
      }>(`/api/v1/experiences/${experienceId}/decisions`, {
        method: 'POST',
        body: JSON.stringify({
          outcome: payload.outcome,
          expected_version: payload.expectedVersion,
          reviewer: payload.reviewer,
          rationale: payload.rationale,
        }),
      });
      return {
        id: item.id,
        version: item.version,
        status: item.status,
        runId: item.origin.run_id,
        fieldKey: item.origin.field_key,
        reviewId: item.origin.review_id,
        evidenceIds: item.proposal.evidence_ids,
        errorType: item.proposal.error_type,
        scenario: item.proposal.scenario,
        correction: item.proposal.correction,
        rule: item.proposal.rule,
        keywords: item.proposal.keywords,
        proposedBy: item.proposal.proposed_by,
        createdAt: formatIsoTime(item.created_at),
        decision: item.decision ?? null,
      };
    },

    async getDemoImportPreset() {
      throw new ApiClientError(
        400,
        'api_mode_preset_unsupported',
        '请直接上传机构审核表格（.xlsx / .csv / .json）。',
      );
    },

    async parseImportDraft(input) {
      return parseCsvOrJsonDraft(input);
    },

    async previewExcel(file: File, sheetName?: string): Promise<ExcelPreviewResult> {
      const formData = new FormData();
      formData.append('file', file);
      const raw = await apiRequest<{
        sheets: Array<{
          sheet_name: string;
          header_row: number;
          columns: string[];
          suggested_column_mapping: Partial<Record<ExcelMappingFieldKey, string>>;
          rows: Array<{ source_row_index: number; raw_row: Record<string, unknown> }>;
          row_count: number;
        }>;
      }>('/api/v1/batches/preview-excel', {
        method: 'POST',
        body: formData,
      });

      const sheet = raw.sheets.find((item) => item.sheet_name === sheetName)
        ?? raw.sheets.find((item) => item.suggested_column_mapping.statement)
        ?? raw.sheets[0];
      return {
        fileName: file.name,
        sheets: raw.sheets.map((item) => item.sheet_name),
        selectedSheet: sheet.sheet_name,
        headerRow: sheet.header_row,
        columns: sheet.columns,
        suggestedMapping: sheet.suggested_column_mapping,
        previewRows: sheet.rows.map((row) => ({
          sourceRowIndex: row.source_row_index,
          values: Object.fromEntries(Object.entries(row.raw_row).map(([key, value]) => [key, String(value ?? '')])),
          issues: [],
        })),
        totalRows: sheet.row_count,
        warnings: [],
        blockingErrors: [],
      };
    },

    async importExcel({ file, title, datasetScope, sheetName, headerRow, columnMapping, isMockSample }): Promise<BatchSummary> {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('title', title);
      formData.append('dataset_scope', datasetScope);
      formData.append('sheet_name', sheetName);
      formData.append('is_mock_sample', String(isMockSample));
      if (headerRow !== undefined) formData.append('header_row', String(headerRow));
      formData.append('column_mapping', JSON.stringify(
        Object.fromEntries(Object.entries(columnMapping).filter(([, column]) => column)),
      ));

      const batch = await apiRequest<BackendBatchRaw>('/api/v1/batches/import-excel', {
        method: 'POST',
        body: formData,
      });
      cachedBatches = [batch, ...cachedBatches];
      return {
        id: batch.id,
        batchCode: batch.id,
        title: batch.title,
        totalEntries: batch.entries.length,
        archivedConfirmedCount: 0,
        entityTypeLabel: batch.entry_type,
        lastUpdated: formatIsoTime(batch.created_at),
        volunteerNames: sessionStore.getSnapshot().auth.user?.display_name ?? '评审员',
        datasetScope: batch.dataset_scope ?? datasetScope,
        isMockSample: Boolean(batch.is_mock_sample),
      };
    },

    async listTasks(batchId, scope): Promise<SimulatedVerificationTask[]> {
      const batches = await fetchBatches(scope);
      const targetBatches = batchId
        ? batches.filter((b) => b.id === batchId)
        : batches.slice(0, 5);
      const results: SimulatedVerificationTask[] = [];

      for (const b of targetBatches) {
        const jobs = await apiRequest<BackendJobRaw[]>(`/api/v1/batches/${b.id}/jobs`);
        for (const j of jobs) {
          results.push(mapJobToTask(j, b.title));
        }
      }
      return results;
    },

    async startBatchVerification(batchId, options): Promise<SimulatedVerificationTask> {
      const job = await apiRequest<BackendJobRaw>(`/api/v1/batches/${batchId}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          retrieval_mode: options.retrievalMode,
        }),
      });
      const b = cachedBatches.find((item) => item.id === batchId);
      return mapJobToTask(job, b?.title ?? batchId);
    },

    async getJob(jobId): Promise<SimulatedVerificationTask> {
      const job = await apiRequest<BackendJobRaw>(`/api/v1/jobs/${jobId}`);
      const b = cachedBatches.find((item) => item.id === job.batch_id);
      return mapJobToTask(job, b?.title ?? job.batch_id);
    },

    async resumeJob(jobId): Promise<SimulatedVerificationTask> {
      const job = await apiRequest<BackendJobRaw>(`/api/v1/jobs/${jobId}/resume`, {
        method: 'POST',
      });
      const b = cachedBatches.find((item) => item.id === job.batch_id);
      return mapJobToTask(job, b?.title ?? job.batch_id);
    },

    async startSimulatedBatchTask() {
      throw new ApiClientError(
        400,
        'api_mode_use_real_batch',
        '请先导入批次再执行批次核验。',
      );
    },

    async advanceSimulatedTask() {
      throw new ApiClientError(400, 'api_mode_no_manual_advance', '正式任务由服务端后台推进。');
    },

    async retryFailedTaskItems() {
      throw new ApiClientError(400, 'api_mode_use_resume', '请使用「恢复中断任务」或「单条重核」。');
    },

    async listTrustedSources(): Promise<TrustedSourceDraft[]> {
      const raw = await apiRequest<
        Array<{
          id?: string;
          key?: string;
          name: string;
          url?: string;
          domain?: string;
          category?: string;
          access_scope?: string;
          date_rule?: string;
          priority?: number;
          enabled?: boolean;
          auth_status?: TrustedSourceDraft['authStatus'];
          trust_score?: number | null;
          notes?: string;
        }>
      >('/api/v1/sources');

      return raw.map((src, idx) => ({
        id: src.id ?? src.key ?? `src-${idx + 1}`,
        sourceKey: src.key ?? src.id,
        name: src.name,
        channelOrDomain: src.url ?? src.domain ?? '已配置来源',
        category: src.category ?? '机构配置来源',
        accessScope: src.access_scope ?? '服务端白名单配置',
        dateRuleDraft: src.date_rule ?? '按发布日期/检索时间记录',
        priority: src.priority ?? idx + 1,
        enabled: src.enabled ?? true,
        authStatus: src.auth_status ?? 'demo_whitelist',
        notes: src.notes ?? '',
        isDraftDemo: false,
        readOnly: true,
        trustScore: src.trust_score ?? null,
      }));
    },

    async toggleTrustedSource() {
      throw new ApiClientError(403, 'forbidden', '当前后端白名单由服务端配置文件管理，前端为只读视图。');
    },

    async addTrustedSourceDraft(_input: NewTrustedSourceInput) {
      throw new ApiClientError(403, 'forbidden', '当前后端白名单由服务端配置文件管理，前端不可新增来源。');
    },

    async updateTrustedSourceDraft() {
      throw new ApiClientError(403, 'forbidden', '当前后端白名单由服务端配置文件管理，前端为只读视图。');
    },

    async removeTrustedSourceDraft() {
      throw new ApiClientError(403, 'forbidden', '当前后端白名单由服务端配置文件管理，前端为只读视图。');
    },

    async listHistoryBatches(scope): Promise<HistoryBatchRecord[]> {
      const batches = await fetchBatches(scope);
      return batches.map((b) => ({
        id: b.id,
        batchCode: b.id,
        title: b.title,
        entityTypeLabel: b.entry_type,
        createdAt: formatIsoTime(b.created_at),
        lastVerifiedAt: formatIsoTime(b.created_at),
        reviewer: sessionStore.getSnapshot().auth.user?.display_name ?? '评审员',
        totalEntries: b.entries.length,
        confirmedCount: 0,
        conflictCount: 0,
        updateCount: 0,
        insufficientCount: 0,
        deferredCount: 0,
        status: 'in_review',
        entryIds: b.entries.map((e) => e.id),
        datasetScope: b.dataset_scope ?? 'institution_official',
        isSimulated: false,
      }));
    },

    async getBatchMetrics(batchCodeOrId): Promise<BatchMetrics> {
      const raw = await apiRequest<Partial<WorkloadMetrics> & {
        batch_id?: string;
        total_entries?: number;
        verified_entries?: number;
        pending_entries?: number;
        change_status_counts?: Partial<Record<AgentVerdict, number>>;
        evidence_tier_counts?: Partial<Record<EvidenceTier, number>>;
        review_status_counts?: Record<string, number>;
        mandatory_human_review_count?: number;
        model_tokens?: number | null;
        avg_elapsed_seconds?: number | null;
        estimated_model_cost?: number | null;
      }>(`/api/v1/batches/${batchCodeOrId}/metrics`);

      return {
        workload: raw.reviewer_workload && raw.cost_mode ? {
          reviewer_workload: raw.reviewer_workload,
          pages_fetched: raw.pages_fetched ?? 0,
          model_calls: raw.model_calls ?? 0,
          model_tokens: raw.model_tokens ?? null,
          avg_duration_ms: raw.avg_duration_ms ?? null,
          estimated_cost_cny: raw.estimated_cost_cny ?? null,
          cost_mode: raw.cost_mode,
        } : undefined,
        batchCode: raw.batch_id ?? batchCodeOrId,
        totalEntries: raw.total_entries ?? 0,
        verifiedEntries: raw.verified_entries ?? 0,
        pendingEntries: raw.pending_entries ?? 0,
        verdictCounts: {
          unchanged: raw.change_status_counts?.unchanged ?? 0,
          update: raw.change_status_counts?.update ?? 0,
          conflict: raw.change_status_counts?.conflict ?? 0,
          insufficient: raw.change_status_counts?.insufficient ?? 0,
        },
        tierCounts: {
          A_verified: raw.evidence_tier_counts?.A_verified ?? 0,
          B_inferred: raw.evidence_tier_counts?.B_inferred ?? 0,
          C_unverified: raw.evidence_tier_counts?.C_unverified ?? 0,
        },
        reviewCounts: raw.review_status_counts ?? {},
        mandatoryHumanReviewCount: raw.mandatory_human_review_count ?? 0,
        totalModelTokens: raw.model_tokens ?? null,
        avgElapsedSeconds: raw.avg_elapsed_seconds ?? null,
        totalEstimatedCost: raw.estimated_model_cost ?? null,
      };
    },

    async buildExportPreview(batchCode, format, selectedSheets = ['summary', 'conflicts', 'insufficient', 'evidences', 'audit_log']): Promise<ExportPreviewBundle> {
      const stamp = formatIsoTime(new Date().toISOString());
      const entries =
        cachedEntries.length > 0 && cachedEntries[0].batchId === batchCode
          ? cachedEntries
          : await this.listEntries(sessionStore.getSnapshot().datasetScope, batchCode);

      return {
        batchCode,
        fileName: `audit-${batchCode}.${format}`,
        format,
        generatedAt: stamp,
        sheets: selectedSheets.map((key) => {
          if (key === 'conflicts') {
            const rows = entries.flatMap((e) =>
              e.fields
                .filter((f) => f.agentVerdict === 'conflict')
                .map((f) => [
                  e.code,
                  e.name,
                  f.label,
                  f.originalValue,
                  f.decision?.chosenValue ?? '未指定',
                  f.reviewStatus,
                  f.decision?.rationale ?? '待人工裁决',
                ]),
            );
            return {
              key,
              label: '冲突裁决表',
              rowCount: rows.length,
              columns: ['编号', '主体', '字段', '原始值', '采信值', '状态', '依据'],
              rows,
            };
          }
          if (key === 'insufficient') {
            const rows = entries.flatMap((e) =>
              e.fields
                .filter((f) => f.agentVerdict === 'insufficient' || f.reviewStatus === 'deferred')
                .map((f) => [e.code, e.name, f.label, f.originalValue, f.reviewStatus, f.reviewAgentComment]),
            );
            return {
              key,
              label: '待核实清单',
              rowCount: rows.length,
              columns: ['编号', '主体', '字段', '原值', '状态', '说明'],
              rows,
            };
          }
          if (key === 'evidences') {
            const rows = entries.flatMap((e) =>
              e.fields.flatMap((f) =>
                f.evidences.map((ev) => [
                  e.name,
                  f.label,
                  ev.evidenceKind ?? 'fetched_evidence',
                  ev.candidateValue,
                  ev.sourceName,
                  ev.publishedDate || '暂无发布日期',
                ]),
              ),
            );
            return {
              key,
              label: '原文证据表',
              rowCount: rows.length,
              columns: ['主体', '字段', '证据类型', '候选值', '来源', '发布日期'],
              rows,
            };
          }
          if (key === 'audit_log') {
            const rows = entries.flatMap((e) =>
              e.fields
                .filter((f) => Boolean(f.decision))
                .map((f) => [
                  e.code,
                  e.name,
                  f.decision!.decidedAt,
                  `${f.label}:${f.decision!.outcome}`,
                  f.decision!.reviewer,
                ]),
            );
            return {
              key,
              label: '审核操作日志',
              rowCount: rows.length,
              columns: ['编号', '主体', '时间', '操作', '评审员'],
              rows,
            };
          }
          const rows = entries.flatMap((e) =>
            e.fields.map((f) => [
              e.code,
              e.name,
              f.label,
              f.originalValue,
              f.decision?.chosenValue ?? f.candidateDisplay,
              f.agentVerdict,
              f.evidenceTier ?? 'C_unverified',
              f.reviewStatus,
            ]),
          );
          return {
            key: 'summary',
            label: '修订汇总表',
            rowCount: rows.length,
            columns: ['编号', '主体', '字段', '原值', '候选/采信值', '判断', '证据层', '人工状态'],
            rows,
          };
        }),
      };
    },

    async generateExportFile(batchCode, format): Promise<GeneratedExportFile> {
      const baseUrl = getApiBaseUrl();
      const { accessToken } = sessionStore.getSnapshot().auth;
      const headers = new Headers();
      if (accessToken) {
        headers.set('Authorization', `Bearer ${accessToken}`);
      }
      const queryFormat = format === 'xlsx' ? 'xlsx' : 'json';

      let response: Response;
      try {
        response = await fetch(
          `${baseUrl}/api/v1/batches/${batchCode}/export?format=${queryFormat}`,
          { method: 'GET', headers },
        );
      } catch (err) {
        throw new ApiClientError(
          0,
          'network_unreachable',
          `导出未完成。${apiUnavailableMessage(baseUrl)}`,
          err,
        );
      }

      if (!response.ok) {
        let parsedBody: unknown = null;
        try {
          parsedBody = await response.json();
        } catch {
          parsedBody = null;
        }
        const { code, message } = parseErrorDetail(parsedBody, response.status);
        if (response.status === 401) sessionStore.handleUnauthorized(message);
        throw new ApiClientError(response.status, code, message, parsedBody);
      }

      const blob = await response.blob();
      const fileName = extractFilenameFromDisposition(
        response.headers.get('Content-Disposition'),
        `audit-${batchCode}.${queryFormat}`,
      );
      return {
        fileName,
        mimeType:
          response.headers.get('Content-Type') ??
          (queryFormat === 'xlsx'
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'application/json;charset=utf-8'),
        content: blob,
        generatedAt: formatIsoTime(new Date().toISOString()),
      };
    },
  };
}
