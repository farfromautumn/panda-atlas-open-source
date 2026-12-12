import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SemanticTimeBadges } from './ResearchMetadataBadges';
import { EvidenceTierBadge } from './StatusPill';
import { copilotStore } from '../services/copilotStore';
import { researchApi } from '../services/researchApi';
import {
  canWriteReviewActions,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  CandidateBaseline,
  FieldComparisonItem,
  NavigateOptions,
  ReviewStateMode,
  ResearchAgentTrace,
  ResearchConflictRecord,
  ResearchConflictResolutionAction,
  ResearchRedlineFlag,
  ResearchReviewCard,
  SupplementalPoolStatus,
  WorkbenchRoute,
} from '../types/verification';

interface ResearchConflictsViewProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
  onPendingCountChange?: (count: number) => void;
  initialConflictId?: string;
}

export const CATEGORY_LABELS: Record<string, string> = {
  location: '现居场馆/地点',
  gender: '性别',
  birth: '出生信息',
  identity: '身份/谱系',
  kinship: '亲缘关系',
  event: '动态事件',
  other: '其他属性',
};

const CATEGORY_FIELD_LABELS: Record<string, string> = {
  location: '现居地',
  gender: '性别',
  birth: '出生日期',
  identity: '谱系号',
  event: '事件',
  kinship: '亲属关系',
};

export const CONFLICT_TYPE_LABELS: Record<string, string> = {
  baseline_conflict: '与现库资料冲突',
  multi_source_competing: '多来源候选竞争',
  redline_mandatory_review: '命中红线强制复核',
  identity_mismatch: '身份与谱系不一致',
};

const REDLINE_LABELS: Record<ResearchRedlineFlag, string> = {
  studbook_name_conflict: '谱系号与名字冲突',
  gender_correction: '性别更正',
  sensitive_identity_pii: '敏感身份隐私',
  sensitive_precise_location: '精确位置敏感',
};

/** Only these flags earn a quiet inline note in the header; other redlines stay in the conclusion line. */
const SENSITIVE_NOTICE_FLAGS: ResearchRedlineFlag[] = [
  'gender_correction',
  'sensitive_identity_pii',
  'sensitive_precise_location',
];

const ACTION_LABELS: Record<ResearchConflictResolutionAction, string> = {
  approve_candidate: '采纳候选进入待发布',
  keep_baseline: '保留现库旧值',
  mark_uncertain: '标为待核实',
  confirm_identity: '确认个体身份',
};

const RESOLUTION_NOTICES: Record<ResearchConflictResolutionAction, string> = {
  approve_candidate:
    '已完成裁决：已合并写入本地隔离业务库，并同步加入「小程序待发布队列」（待发布审批与导出）。',
  keep_baseline: '已完成裁决：已保留现库原值，候选修订未采纳。',
  mark_uncertain: '已完成裁决：该候选已标为待核实，后续可继续查证。',
  confirm_identity: '已完成身份确认：候选证据已归入所选底库个体，别名按版本历史记录。',
};

const RESOLVE_ERROR_MESSAGES: Record<string, string> = {
  research_conflict_already_resolved: '该审核卡已完成处理，队列已刷新。',
  candidate_panda_required: '请先在候选档案表中选择对应个体。',
  conflict_candidate_required: '请选择要采信的候选陈述。',
  research_baseline_changed: '底库记录已更新，请核对最新版本后再提交。',
  research_conflict_not_found: '未找到该审核卡，可能已被移除。',
  research_panda_not_found: '所选底库档案不存在，请刷新后重试。',
};

const DEFAULT_ANALYSIS_REASONS: Record<string, string> = {
  identity_mismatch: '网页涉及同名或同谱系号个体，身份线索存在歧义，请人工确认对应的底库个体。',
  baseline_conflict: '网页信息与资料库记录不一致，请对照原文与资料库确认后再裁决。',
  multi_source_competing: '多个来源对同一字段给出不同说法，请人工比对原文后裁决。',
  redline_mandatory_review: '命中需人工复核的敏感标记，不得自动发布。',
};

const AGENT_VERDICT_LABELS: Record<string, string> = {
  verified_update: '核验可更新',
  conflict: '确认为冲突',
  needs_verification: '待进一步核实',
  unchanged: '与底库一致',
  skip_noise: '过滤噪声',
};

const AGENT_TERMINATION_LABELS: Record<string, string> = {
  round_limit: '已达最大检索轮次，移交人工',
  ai_budget_exceeded: '已达费用预算上限，安全止损',
  mock_schema_fallback: '已回退确定性规则兜底',
};

const AGENT_NODE_LABELS: Record<string, string> = {
  supervisor: '调度决策',
  query_db: '查询底库',
  retrieval_agent: '联网检索',
  review_agent: '证据研判',
  finalize: '汇总定论',
};

const AGENT_TOOL_LABELS: Record<string, string> = {
  query_library: '底库查询',
  retrieve_web: '网页检索',
};

const FIELD_STATUS_META: Record<
  FieldComparisonItem['status'],
  { label: string; className: string }
> = {
  match: { label: '一致', className: 'text-[var(--status-update)]' },
  conflict: { label: '冲突', className: 'text-[var(--status-conflict)]' },
  new_value: { label: '可补全', className: 'text-[var(--status-verify)]' },
  missing_baseline: { label: '未关联档案', className: 'text-[var(--ink-secondary)]' },
};

type StatusTone = 'conflict' | 'verify' | 'update';

function toneTextClass(tone: StatusTone): string {
  if (tone === 'update') return 'text-[var(--status-update)]';
  if (tone === 'conflict') return 'text-[var(--status-conflict)]';
  return 'text-[var(--status-verify)]';
}

function cardStatusMeta(
  record: Pick<ResearchReviewCard, 'conflict_type' | 'panda_id' | 'status' | 'state_mode'>,
): { label: string; tone: StatusTone } {
  if (record.status === 'resolved') return { label: '已处理', tone: 'update' };
  if (
    record.state_mode === 'identity_insufficient' ||
    (record.conflict_type === 'identity_mismatch' && !record.panda_id)
  ) {
    return { label: '身份待确认', tone: 'conflict' };
  }
  return { label: '待裁决', tone: 'verify' };
}

function resolveStateMode(card: ResearchReviewCard): ReviewStateMode {
  if (card.state_mode) return card.state_mode;
  return card.conflict_type === 'identity_mismatch' && !card.panda_id
    ? 'identity_insufficient'
    : 'conflict_ready';
}

function formatEvidenceDate(raw: string | null | undefined): string {
  const value = raw?.trim();
  if (!value) return '';
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value;
}

/** Strip the stored agent dump so the main view carries no internal IDs or English enums. */
export function cleanAnalysisReason(reason: string): string {
  let text = (reason || '').replace(/\s*候选底库记录：[\s\S]*?(?=。请人工确认|$)/, '');
  text = text.replace(/请人工确认网页信息对应的个体。?/g, '');
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:panda|fact|conf|run)_[0-9a-f]{6,}(?![A-Za-z0-9_])/gi,
    '相关档案',
  );
  text = text.replace(/(?<![A-Za-z0-9_])[A-Za-z]+_[A-Za-z_]+(?![A-Za-z0-9_])/g, '');
  text = text.replace(/\bfact(\d+)\b/gi, '信息条目$1');
  text = text.replace(/\bfacts?\b/gi, '线索');
  text = text.replace(/\bconflicts?\b/gi, '冲突');
  text = text.replace(/\bgaps?\b/gi, '待核实缺口');
  text = text.replace(/下一步[：:][\s\S]*$/, '');
  text = text.replace(/(当前动作|判断依据)[：:]\s*/g, '');
  text = text.replace(/Supervisor/g, '复核代理');
  text = text.replace(/\s+/g, ' ');
  text = text.replace(/[，,]\s*[，,]/g, '，');
  text = text.replace(/。{2,}/g, '。').replace(/。$/, '').trim();
  return text.replace(/^[，,；;。\s]+|[，,；;。\s]+$/g, '');
}

function candidateProfileLine(candidate: {
  gender?: string | null;
  birth_date?: string | null;
  death_date?: string | null;
  current_location?: string | null;
}): string {
  const parts: string[] = [];
  if (candidate.gender) parts.push(candidate.gender);
  const birth = formatEvidenceDate(candidate.birth_date);
  const death = formatEvidenceDate(candidate.death_date);
  if (birth) parts.push(`生于 ${birth}`);
  if (death) parts.push(`卒于 ${death}`);
  if (candidate.current_location) parts.push(candidate.current_location);
  return parts.join(' · ');
}

function candidateFieldValue(candidate: CandidateBaseline, fieldKey: string): string | null {
  switch (fieldKey) {
    case 'current_location':
      return candidate.current_location;
    case 'gender':
      return candidate.gender;
    case 'birth_date':
    case 'birth':
      return candidate.birth_date;
    case 'studbook_id':
    case 'identity':
      return candidate.studbook_id;
    default:
      return null;
  }
}

function getApiErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : '';
  }
  return '';
}

/** Historical conflict rows may lack the new aggregated fields; derive readable fallbacks. */
function normalizeCard(record: ResearchConflictRecord): ResearchReviewCard {
  const candidate = record as ResearchConflictRecord & Partial<ResearchReviewCard>;
  const evidences = candidate.competing_evidences ?? [];
  const comparisons =
    candidate.field_comparisons && candidate.field_comparisons.length > 0
      ? candidate.field_comparisons
      : evidences.map((evidence) => ({
          field_key: candidate.category || 'fact_statement',
          field_label: CATEGORY_FIELD_LABELS[candidate.category] ?? '事实描述',
          baseline_value: null,
          candidate_value: evidence.statement,
          fact_id: evidence.fact_id,
          evidence: {
            verbatim_quote: evidence.verbatim_quote,
            source_url: evidence.source_url,
            source_name: evidence.source_name,
            published_on: evidence.published_on ?? evidence.observed_on ?? null,
          },
          status: 'conflict' as const,
          conflict_id: candidate.id,
        }));
  return {
    ...candidate,
    analysis_reason:
      candidate.analysis_reason ??
      DEFAULT_ANALYSIS_REASONS[candidate.conflict_type] ??
      '该候选修订需人工审核。',
    candidate_baselines: candidate.candidate_baselines ?? [],
    field_comparisons: comparisons,
    timeline_events: candidate.timeline_events ?? [],
    chosen_panda_id: candidate.chosen_panda_id ?? null,
    agent_trace: candidate.agent_trace ?? null,
    state_mode:
      candidate.state_mode ??
      (candidate.conflict_type === 'identity_mismatch' && !candidate.panda_id
        ? 'identity_insufficient'
        : 'conflict_ready'),
    review_brief: candidate.review_brief ?? null,
    shortlisted_candidates: candidate.shortlisted_candidates ?? [],
    excluded_candidates: candidate.excluded_candidates ?? [],
    pool_status: candidate.pool_status ?? null,
  };
}

export const AgentTraceDetails: React.FC<{ trace: ResearchAgentTrace }> = ({ trace }) => {
  const verdict = trace.verdict?.trim();
  const reason = trace.analysis_reason ? cleanAnalysisReason(trace.analysis_reason) : '';
  const overrideReason = trace.override_reason
    ? cleanAnalysisReason(trace.override_reason)
    : '';
  const duplicates = trace.duplicate_panda_ids ?? [];
  const nodes = trace.nodes_visited ?? [];
  const tools = trace.tools_called ?? [];
  const termination = trace.termination_reason?.trim();
  return (
    <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
      <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] rounded-[5px]">
        查看 AI 智能体审核轨迹
      </summary>
      <div className="border-t border-[var(--border-hairline)] p-3.5 space-y-2 text-[12.5px] text-[var(--ink-primary)]">
        {verdict && (
          <p>
            <span className="font-medium">审核结论：</span>
            {AGENT_VERDICT_LABELS[verdict] ?? verdict}
          </p>
        )}
        {reason && (
          <p className="leading-relaxed break-words">
            <span className="font-medium">推理依据：</span>
            {reason}
          </p>
        )}
        {trace.overrides_python_hint === true && (
          <p className="leading-relaxed break-words">
            <span className="font-medium">初筛纠偏：</span>
            已推翻规则初筛线索
            {overrideReason ? `（${overrideReason}）` : ''}
          </p>
        )}
        {duplicates.length > 0 && (
          <p className="leading-relaxed">
            <span className="font-medium">底库双行提示：</span>
            同体保留的历史双行记录数：{duplicates.length} 条（严禁删并 904 原始行）
          </p>
        )}
        {(nodes.length > 0 || tools.length > 0) && (
          <div className="space-y-1">
            <p className="font-medium">图节点与工具轨迹：</p>
            {nodes.length > 0 && (
              <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                节点顺序：{nodes.map((node) => AGENT_NODE_LABELS[node] ?? node).join(' → ')}
              </p>
            )}
            {tools.length > 0 && (
              <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                已调用工具：
                {Array.from(new Set(tools))
                  .map((tool) => AGENT_TOOL_LABELS[tool] ?? tool)
                  .join('、')}
              </p>
            )}
          </div>
        )}
        {termination && (
          <p className="leading-relaxed">
            <span className="font-medium">止损与边界说明：</span>
            {AGENT_TERMINATION_LABELS[termination] ?? termination}
          </p>
        )}
      </div>
    </details>
  );
};

export const ResearchConflictsView: React.FC<ResearchConflictsViewProps> = ({
  onNavigate,
  onPendingCountChange,
  initialConflictId,
}) => {
  const session = useSessionStore();
  const canWrite = canWriteReviewActions(session.auth.user);
  const viewerOnly = isViewerRole(session.auth.user);

  const [statusFilter, setStatusFilter] = useState<'pending' | 'resolved' | 'all'>('pending');
  const [cards, setCards] = useState<ResearchReviewCard[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [action, setAction] = useState<ResearchConflictResolutionAction>('approve_candidate');
  const [chosenStatement, setChosenStatement] = useState('');
  const [candidatePandaId, setCandidatePandaId] = useState('');
  const [rationale, setRationale] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [autoClosedCount, setAutoClosedCount] = useState(0);
  const [expandedBioIds, setExpandedBioIds] = useState<string[]>([]);
  const [pendingFill, setPendingFill] = useState<{ conflictId: string; rationale: string } | null>(
    null,
  );
  const appliedInitialConflictRef = useRef<string | null>(null);
  const cardsRef = useRef<ResearchReviewCard[]>([]);
  cardsRef.current = cards;

  const loadCards = useCallback(async () => {
    if (!session.auth.user) {
      setCards([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [pendingCards, currentCards] = await Promise.all([
        researchApi.listReviewCards('pending'),
        statusFilter === 'pending'
          ? Promise.resolve<ResearchReviewCard[] | null>(null)
          : researchApi.listReviewCards(statusFilter === 'all' ? undefined : statusFilter),
      ]);
      const normalizedPending = pendingCards.map(normalizeCard);
      const normalizedCurrent = (currentCards ?? pendingCards).map(normalizeCard);
      onPendingCountChange?.(normalizedPending.length);
      setCards(normalizedCurrent);
      setSelectedId((prev) =>
        normalizedCurrent.some((c) => c.id === prev) ? prev : normalizedCurrent[0]?.id ?? '',
      );
    } catch (primaryErr) {
      try {
        const [pendingConflicts, currentConflicts] = await Promise.all([
          researchApi.listResearchConflicts('pending'),
          statusFilter === 'pending'
            ? Promise.resolve<ResearchConflictRecord[] | null>(null)
            : researchApi.listResearchConflicts(statusFilter === 'all' ? undefined : statusFilter),
        ]);
        const normalizedPending = pendingConflicts.map(normalizeCard);
        const normalizedCurrent = (currentConflicts ?? pendingConflicts).map(normalizeCard);
        onPendingCountChange?.(normalizedPending.length);
        setCards(normalizedCurrent);
        setSelectedId((prev) =>
          normalizedCurrent.some((c) => c.id === prev) ? prev : normalizedCurrent[0]?.id ?? '',
        );
      } catch (fallbackErr) {
        setErrorMsg(
          fallbackErr instanceof Error
            ? fallbackErr.message
            : primaryErr instanceof Error
              ? primaryErr.message
              : '加载个体审核卡片失败。',
        );
      }
    } finally {
      setLoading(false);
    }
  }, [session.auth.user, statusFilter, onPendingCountChange]);

  useEffect(() => {
    loadCards();
  }, [loadCards]);

  useEffect(() => {
    if (!session.auth.accessToken) {
      setAutoClosedCount(0);
      return;
    }
    let cancelled = false;
    researchApi
      .listPublishQueue('pending')
      .then((items) => {
        if (cancelled) return;
        setAutoClosedCount(items.filter((item) => item.origin === 'auto_no_conflict').length);
      })
      .catch(() => {
        if (!cancelled) setAutoClosedCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [session.auth.accessToken]);

  const currentCard = useMemo(
    () => cards.find((c) => c.id === selectedId) ?? cards[0] ?? null,
    [cards, selectedId],
  );

  useEffect(() => {
    if (!currentCard) return;
    const unbound = currentCard.conflict_type === 'identity_mismatch' && !currentCard.panda_id;
    const pending = currentCard.status === 'pending';
    setAction(
      pending
        ? unbound
          ? 'confirm_identity'
          : 'approve_candidate'
        : currentCard.resolution_action ?? 'approve_candidate',
    );
    setCandidatePandaId(
      pending
        ? unbound
          ? ''
          : currentCard.panda_id ?? ''
        : currentCard.chosen_panda_id ?? currentCard.panda_id ?? '',
    );
    setChosenStatement(
      currentCard.chosen_statement ??
        (unbound && pending ? '' : currentCard.competing_evidences[0]?.statement ?? ''),
    );
    setRationale(
      currentCard.rationale ?? currentCard.review_brief?.draft_rationale?.trim() ?? '',
    );
    setExpandedBioIds([]);
  }, [currentCard?.id, currentCard?.status]);

  useEffect(() => {
    if (!currentCard || currentCard.status !== 'pending') return;
    const draft = currentCard.review_brief?.draft_rationale?.trim() ?? '';
    if (draft) setRationale((prev) => (prev.trim() ? prev : draft));
  }, [
    currentCard?.id,
    currentCard?.status,
    currentCard?.state_mode,
    currentCard?.rechecked_at,
  ]);

  useEffect(() => {
    if (!initialConflictId || appliedInitialConflictRef.current === initialConflictId) return;
    if (cards.some((card) => card.id === initialConflictId)) {
      appliedInitialConflictRef.current = initialConflictId;
      setSelectedId(initialConflictId);
    }
  }, [initialConflictId, cards]);

  useEffect(() => {
    if (!currentCard) {
      copilotStore.setConflictContext(null);
      return;
    }
    copilotStore.setConflictContext({
      conflictId: currentCard.id,
      conflictLabel: `${currentCard.panda_name || '未命名个体'}${currentCard.studbook_id ? ` #${currentCard.studbook_id}` : ''}`,
      pandaId: currentCard.panda_id,
      runId: currentCard.run_id,
    });
  }, [currentCard?.id, currentCard?.panda_id, currentCard?.run_id, currentCard?.panda_name, currentCard?.studbook_id]);

  useEffect(
    () => () => {
      copilotStore.setConflictContext(null);
    },
    [],
  );

  useEffect(
    () =>
      copilotStore.subscribeConflictRechecked((card) => {
        const normalized = normalizeCard(card);
        setCards((prev) => prev.map((item) => (item.id === normalized.id ? normalized : item)));
        setNoticeMsg('AI 已完成受控补检重核，卡片已就地刷新。');
      }),
    [],
  );

  useEffect(
    () =>
      copilotStore.subscribeFillRationale((conflictId, draftRationale) => {
        setPendingFill({ conflictId, rationale: draftRationale });
        setSelectedId(conflictId);
        if (!cardsRef.current.some((item) => item.id === conflictId)) {
          setStatusFilter('pending');
        }
      }),
    [],
  );

  useEffect(
    () =>
      copilotStore.subscribeWorkbenchSync((sync) => {
        const current = cardsRef.current.find((item) => item.id === sync.conflict_id);
        if (!current) return;
        const previousDraft = current.review_brief?.draft_rationale ?? '';
        setCards((prev) =>
          prev.map((item) => {
            if (item.id === sync.conflict_id) {
              return {
                ...item,
                state_mode: sync.card.state_mode ?? item.state_mode,
                review_brief: sync.card.review_brief ?? item.review_brief,
                pool_status: sync.pool_status ?? item.pool_status,
              };
            }
            if (sync.pool_status && item.run_id === current.run_id) {
              return { ...item, pool_status: sync.pool_status };
            }
            return item;
          }),
        );
        setNoticeMsg('AI 已将核对结果同步到审核卡片。');
        const nextDraft = sync.updated_fields.rationale?.trim() ?? '';
        if (nextDraft && current.status === 'pending') {
          setRationale((prev) =>
            !prev.trim() || prev.trim() === previousDraft.trim() ? nextDraft : prev,
          );
        }
      }),
    [],
  );

  useEffect(() => {
    if (!pendingFill || currentCard?.id !== pendingFill.conflictId) return;
    setRationale(pendingFill.rationale);
    setNoticeMsg('已填入 AI 起草的裁决理由，请核对后决定是否提交。');
    setPendingFill(null);
  }, [pendingFill, currentCard?.id]);

  const sortedTimelineEvents = useMemo(() => {
    const events = currentCard?.timeline_events ?? [];
    return [...events].sort((a, b) => {
      const left = a.event_time ?? '';
      const right = b.event_time ?? '';
      if (!left && !right) return 0;
      if (!left) return 1;
      if (!right) return -1;
      return left.localeCompare(right);
    });
  }, [currentCard]);

  const submitResolution = async (
    nextAction: ResearchConflictResolutionAction,
    options?: { candidateId?: string; statement?: string | null; rationale?: string },
  ) => {
    if (!currentCard || !canWrite || submitting) return;
    const identityUnboundCard =
      currentCard.conflict_type === 'identity_mismatch' && !currentCard.panda_id;
    const overrideRationale = options?.rationale?.trim();
    const effectiveRationale = (overrideRationale ?? rationale).trim();
    const statement =
      options?.statement !== undefined
        ? options.statement
        : nextAction === 'approve_candidate'
          ? chosenStatement.trim()
          : nextAction === 'confirm_identity'
            ? chosenStatement.trim() || null
            : null;
    if (!effectiveRationale) {
      setErrorMsg('请填写人工裁决依据与理由。');
      return;
    }
    if (nextAction === 'confirm_identity') {
      if (!identityUnboundCard) {
        setErrorMsg('当前卡片已绑定底库个体，无需重复确认身份。');
        return;
      }
      if (!(options?.candidateId ?? candidatePandaId)) {
        setErrorMsg('请先在上方「我方 904 档案库同名候选全表」中选定对应个体。');
        return;
      }
    }
    if (nextAction === 'approve_candidate' && !statement) {
      setErrorMsg('采纳候选进入待发布时，请选择采信陈述。');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    const draftRationale = currentCard.review_brief?.draft_rationale?.trim() ?? '';
    const rationaleOrigin =
      draftRationale && effectiveRationale === draftRationale
        ? ('ai_prefilled_confirmed' as const)
        : ('human_edited' as const);
    try {
      const updated = await researchApi.resolveResearchConflict(currentCard.id, {
        action: nextAction,
        chosen_statement:
          nextAction === 'approve_candidate'
            ? statement
            : nextAction === 'confirm_identity'
              ? statement || null
              : null,
        candidate_panda_id:
          nextAction === 'confirm_identity' ? options?.candidateId ?? candidatePandaId : null,
        rationale: effectiveRationale,
        rationale_origin: rationaleOrigin,
      });
      setNoticeMsg(
        RESOLUTION_NOTICES[updated.resolution_action ?? nextAction] ??
          `已完成冲突裁决：${ACTION_LABELS[updated.resolution_action ?? nextAction]}。`,
      );
      await loadCards();
    } catch (err) {
      const code = getApiErrorCode(err);
      if (code === 'research_conflict_already_resolved') {
        setNoticeMsg(RESOLVE_ERROR_MESSAGES[code]);
        await loadCards();
      } else {
        setErrorMsg(
          RESOLVE_ERROR_MESSAGES[code] ??
            (err instanceof Error ? err.message : '提交裁决失败。'),
        );
        if (code === 'research_baseline_changed' || code === 'research_panda_not_found') {
          await loadCards();
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleResolve = (event: React.FormEvent) => {
    event.preventDefault();
    if (!currentCard) return;
    void submitResolution(action);
  };

  const handleAskCopilot = (card: ResearchReviewCard) => {
    copilotStore.requestOpen(
      `请解释「${card.panda_name || '该个体'}」这张审核卡的结论、证据和下一步建议。`,
    );
  };

  const handleFollowUpRecheck = async () => {
    if (!currentCard || !canWrite || rechecking) return;
    setRechecking(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await researchApi.recheckResearchConflict(currentCard.id, {
        allow_web_search: true,
      });
      const normalized = normalizeCard(res.card);
      const previousDraft =
        cardsRef.current.find((item) => item.id === normalized.id)?.review_brief?.draft_rationale
          ?.trim() ?? '';
      setCards((prev) =>
        prev.map((item) =>
          item.id === normalized.id
            ? {
                ...normalized,
                pool_status:
                  res.pool_status ?? normalized.pool_status ?? item.pool_status ?? null,
              }
            : res.pool_status && item.run_id === normalized.run_id
              ? { ...item, pool_status: res.pool_status }
              : item,
        ),
      );
      const nextDraft = normalized.review_brief?.draft_rationale?.trim() ?? '';
      if (nextDraft && normalized.status === 'pending') {
        setRationale((prev) =>
          !prev.trim() || prev.trim() === previousDraft ? nextDraft : prev,
        );
      }
      const pool = res.pool_status ?? normalized.pool_status;
      setNoticeMsg(
        `AI 已完成补充核实：新增页面 ${res.recheck.new_pages} 个、证据 ${res.recheck.new_evidences} 条` +
          (pool ? `，本批补检池剩余 ${pool.remaining_pages}/${pool.total_pages} 页。` : '。'),
      );
    } catch (err) {
      const code = getApiErrorCode(err);
      setErrorMsg(
        code === 'research_recheck_role_required' || (err as { status?: number })?.status === 403
          ? '只读账号仅支持查看与提问，无法发起 AI 继续核实。'
          : code === 'research_conflict_already_resolved'
            ? '该审核卡已完成处理，队列已刷新。'
            : code === 'ai_budget_exceeded'
              ? '本月 AI 费用预算已达上限，已安全止损。'
              : err instanceof Error
                ? err.message
                : '发起 AI 继续核实失败。',
      );
    } finally {
      setRechecking(false);
    }
  };

  const toggleBio = (candidateId: string) => {
    setExpandedBioIds((prev) =>
      prev.includes(candidateId)
        ? prev.filter((id) => id !== candidateId)
        : [...prev, candidateId],
    );
  };

  if (!session.auth.user) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="max-w-[460px] text-center space-y-3 text-[13px]">
          <h2 className="text-[15px] font-semibold">请先登录以审核主动采集冲突</h2>
          <p className="text-[var(--ink-secondary)]">
            支持管理员、审核员与只读账号查看个体级审核卡片与证据原文；评委或外部核验请使用只读账号登录。
          </p>
          <button
            type="button"
            onClick={() => sessionStore.openLoginModal()}
            className="px-4 py-2 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium"
          >
            登录工作台账号
          </button>
        </div>
      </div>
    );
  }

  const identityUnbound = Boolean(
    currentCard && currentCard.conflict_type === 'identity_mismatch' && !currentCard.panda_id,
  );
  const pendingCard = currentCard?.status === 'pending';
  const statusMeta = currentCard ? cardStatusMeta(currentCard) : { label: '', tone: 'verify' as StatusTone };
  const candidateCount = currentCard?.candidate_baselines.length ?? 0;
  const fieldCount = currentCard?.field_comparisons.length ?? 0;
  const evidenceCount = currentCard?.competing_evidences.length ?? 0;
  const selectedCandidate =
    currentCard?.candidate_baselines.find((item) => item.id === candidatePandaId) ?? null;
  const chosenCandidate =
    currentCard?.chosen_panda_id
      ? (currentCard.candidate_baselines.find((item) => item.id === currentCard.chosen_panda_id) ??
        null)
      : null;
  const identityPreviewCandidate =
    currentCard?.conflict_type === 'identity_mismatch' ? selectedCandidate : null;
  const sensitiveFlags = (currentCard?.redline_flags ?? []).filter((flag) =>
    SENSITIVE_NOTICE_FLAGS.includes(flag),
  );
  const cleanReason = currentCard ? cleanAnalysisReason(currentCard.analysis_reason) : '';
  const showCandidateTable = Boolean(
    currentCard &&
      currentCard.conflict_type === 'identity_mismatch' &&
      (identityUnbound || currentCard.status === 'resolved'),
  );

  const stateMode: ReviewStateMode = currentCard ? resolveStateMode(currentCard) : 'conflict_ready';
  const identityMode = stateMode === 'identity_insufficient';
  const brief = currentCard?.review_brief ?? null;
  const shortlisted = currentCard?.shortlisted_candidates ?? [];
  const excludedCandidates = currentCard?.excluded_candidates ?? [];
  const conflictComparisons = (currentCard?.field_comparisons ?? []).filter(
    (item) => item.status === 'conflict' || item.status === 'new_value',
  );
  const primaryComparisons = (conflictComparisons.length > 0
    ? conflictComparisons
    : currentCard?.field_comparisons ?? []
  ).slice(0, 2);
  const secondaryComparisons = (currentCard?.field_comparisons ?? []).filter(
    (item) => !primaryComparisons.includes(item),
  );
  const poolStatus: SupplementalPoolStatus | null =
    currentCard?.pool_status ?? cards.find((item) => item.pool_status)?.pool_status ?? null;
  const recommendedStatement =
    brief?.recommended_statement ??
    shortlisted[0]?.statement ??
    currentCard?.competing_evidences[0]?.statement ??
    '';
  const rationalePrefilled = Boolean(
    brief?.draft_rationale?.trim() && rationale.trim() === brief.draft_rationale.trim(),
  );

  const decisionOptions: Array<{
    key: ResearchConflictResolutionAction;
    label: string;
    hint: string;
  }> = [
    { key: 'approve_candidate', label: '采纳候选进入待发布', hint: '更新隔离库并写入待发布队列' },
    { key: 'keep_baseline', label: '保留数据库原值', hint: '不采纳本次候选修订' },
    { key: 'mark_uncertain', label: '标为待核实', hint: '保留待核实状态' },
  ];

  const canSelectCandidate = canWrite && pendingCard && !submitting;

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden bg-white text-[13px]">
      {/* Left Queue List: individual-level cards */}
      <aside
        aria-label="个体审核队列"
        className="w-[280px] 2xl:w-[320px] shrink-0 h-full border-r border-[var(--border-hairline)] flex flex-col overflow-hidden"
      >
        <div className="p-3 border-b border-[var(--border-hairline)] space-y-2 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[13px]">个体审核队列 ({cards.length})</span>
            <button
              type="button"
              onClick={() => void loadCards()}
              className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline underline-offset-2"
            >
              刷新
            </button>
          </div>

          <div className="flex items-center gap-1">
            {[
              { key: 'pending' as const, label: '待裁决' },
              { key: 'resolved' as const, label: '已处理' },
              { key: 'all' as const, label: '全部' },
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => {
                  setStatusFilter(tab.key);
                  setNoticeMsg(null);
                }}
                className={`px-2 py-1 rounded-[4px] text-[12px] transition-colors ${
                  statusFilter === tab.key
                    ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="space-y-1 pt-0.5">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[var(--ink-secondary)]">本批补检池</span>
              <span className="font-mono-num text-[var(--ink-primary)]">
                {poolStatus
                  ? `${poolStatus.remaining_pages} / ${poolStatus.total_pages} 页待补检`
                  : '暂无补检任务'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                onNavigate('export');
                setNoticeMsg(null);
              }}
              className="flex w-full items-center justify-between gap-2 text-[12px] text-left hover:text-[var(--ink-primary)]"
            >
              <span className="text-[var(--ink-secondary)]">AI 已自主闭环</span>
              <span className="font-mono-num text-[var(--status-update)] underline underline-offset-2">
                {autoClosedCount} 项已入待发布队列 →
              </span>
            </button>
          </div>
        </div>

        <div
          className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]"
          role="listbox"
          aria-label="个体审核卡片列表"
        >
          {loading ? (
            <p className="p-4 text-[var(--ink-secondary)]">正在加载个体审核卡片…</p>
          ) : cards.length === 0 ? (
            <div className="p-5 text-center space-y-2 text-[var(--ink-secondary)]">
              <p>当前筛选条件下暂无审核卡片</p>
              <button
                type="button"
                onClick={() => onNavigate('intake', { tab: 'active' })}
                className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2"
              >
                前往发起 AI 主动采集 →
              </button>
            </div>
          ) : (
            cards.map((item) => {
              const selected = currentCard?.id === item.id;
              const meta = cardStatusMeta(item);
              const candidateCountItem = item.candidate_baselines.length;
              const conflictCountItem = item.field_comparisons.filter(
                (field) => field.status === 'conflict' || field.status === 'new_value',
              ).length;
              let subtitle: string;
              if (resolveStateMode(item) === 'identity_insufficient') {
                subtitle =
                  candidateCountItem > 0
                    ? `需从 ${candidateCountItem} 份我方档案中认领`
                    : '需人工确认对应档案';
              } else {
                const categoryLabel = CATEGORY_LABELS[item.category] ?? '字段';
                subtitle =
                  conflictCountItem > 0
                    ? `${categoryLabel}冲突（${conflictCountItem} 项）`
                    : `待人工核对${categoryLabel}`;
              }
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setSelectedId(item.id);
                    setNoticeMsg(null);
                  }}
                  className={`w-full p-3 text-left space-y-1 transition-colors ${
                    selected ? 'bg-[var(--surface-selected)]' : 'hover:bg-[var(--surface-subtle)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--ink-primary)] truncate">
                      {item.panda_name || '未命名个体'}
                      {item.studbook_id && resolveStateMode(item) !== 'identity_insufficient'
                        ? ` · #${item.studbook_id}`
                        : ''}
                    </span>
                    <span className={`text-[11.5px] shrink-0 font-medium ${toneTextClass(meta.tone)}`}>
                      {meta.label}
                    </span>
                  </div>
                  <div className="text-[12px] text-[var(--ink-secondary)]">
                    {CATEGORY_LABELS[item.category] ?? item.category} ·{' '}
                    {CONFLICT_TYPE_LABELS[item.conflict_type] ?? item.conflict_type}
                  </div>
                  <div className="text-[11.5px] text-[var(--ink-secondary)]">{subtitle}</div>
                  {item.redline_flags.length > 0 && (
                    <div className="text-[11px] text-[var(--status-conflict)]">
                      红线：{item.redline_flags.map((rf) => REDLINE_LABELS[rf] ?? rf).join('、')}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Detail: individual-aggregated review card */}
      <div className="flex-1 min-w-0 h-full overflow-y-auto px-6 py-5">
        <div className="max-w-[940px] mx-auto space-y-5">
          {viewerOnly && (
            <div
              role="status"
              className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
            >
              只读账号可查看个体审核卡片与证据原文、向 AI 助手提问并做只读跳转；提交裁决与 AI 继续核实已锁定。
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]"
            >
              {errorMsg}
            </div>
          )}

          {noticeMsg && (
            <div
              role="status"
              className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-2 text-[var(--status-update)]"
            >
              <span>{noticeMsg}</span>
              <button
                type="button"
                onClick={() => onNavigate('export')}
                className="font-medium underline underline-offset-2 text-[var(--ink-primary)]"
              >
                前往发布与导出 →
              </button>
            </div>
          )}

          {!currentCard ? (
            <div className="p-8 border border-[var(--border-hairline)] rounded-[6px] text-center text-[var(--ink-secondary)] space-y-2">
              <p>选择左侧个体审核卡片进行对照核对，或发起新的 AI 主动采集任务。</p>
            </div>
          ) : (
            <>
              {/* 1. Header: one identity/title row + one quiet status badge */}
              <div className="pb-4 border-b border-[var(--border-hairline)] space-y-1.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <h2 className="text-[21px] font-semibold text-[var(--ink-primary)] leading-tight">
                    {currentCard.panda_name || '未命名个体'}
                  </h2>
                  {!identityMode && currentCard.studbook_id && (
                    <span className="font-mono-num text-[13px] text-[var(--ink-secondary)]">
                      谱系号 {currentCard.studbook_id}
                    </span>
                  )}
                  <span
                    className={`px-2 py-0.5 rounded-[3px] border border-[var(--border-hairline)] text-[11.5px] font-medium ${toneTextClass(statusMeta.tone)}`}
                  >
                    {statusMeta.label}
                  </span>
                  {sensitiveFlags.length > 0 && (
                    <span className="text-[11.5px] text-[var(--status-verify)]">
                      风险提示：
                      {sensitiveFlags.map((flag) => REDLINE_LABELS[flag] ?? flag).join('、')}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => onNavigate('agent-center', { conflictId: currentCard.id })}
                    className="ml-auto text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-2"
                  >
                    查看 AI 协作与证据图谱 →
                  </button>
                </div>
                {!identityMode && (
                  <div className="text-[12.5px] text-[var(--ink-secondary)]">
                    {CATEGORY_LABELS[currentCard.category] ?? currentCard.category} ·{' '}
                    {CONFLICT_TYPE_LABELS[currentCard.conflict_type] ?? currentCard.conflict_type}
                  </div>
                )}
              </div>

              {/* 2. Plain-language AI brief */}
              <section
                aria-label="AI 审核结论摘要"
                className="px-4 py-3 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] space-y-1.5 text-[13px] leading-relaxed"
              >
                <p className="font-semibold text-[var(--ink-primary)]">
                  {brief?.headline ??
                    (identityMode ? '该个体身份仍待确认' : '该字段需要人工核对')}
                </p>
                <p className="text-[var(--ink-secondary)]">
                  {(brief?.summary ? cleanAnalysisReason(brief.summary) : '') ||
                    cleanReason ||
                    (identityMode
                      ? '网页线索指向多个可能个体，请先核对候选档案与证据原文。'
                      : '网页信息与底库记录不一致，请对照证据原文后裁决。')}
                </p>
                {!identityMode && recommendedStatement && (
                  <p className="text-[12.5px] text-[var(--ink-primary)]">
                    <span className="font-medium">AI 建议采用：</span>
                    {recommendedStatement}
                  </p>
                )}
              </section>

              {identityMode && brief?.web_clue_summary && (
                <section
                  aria-label="外部网页线索"
                  className="px-4 py-3 border border-[var(--border-hairline)] rounded-[5px] space-y-1.5 text-[12.5px] leading-relaxed"
                >
                  <p className="font-semibold text-[var(--ink-primary)]">外部网页线索</p>
                  <p className="text-[var(--ink-secondary)]">
                    {brief.web_clue_summary.replace(/^外部网页线索[：:]\s*/, '')}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                    <span>来源：</span>
                    {Array.from(
                      new Map(
                        currentCard.competing_evidences
                          .filter((evidence) => evidence.source_url)
                          .map((evidence) => [evidence.source_url, evidence]),
                      ).values(),
                    )
                      .slice(0, 3)
                      .map((evidence) => (
                        <a
                          key={evidence.fact_id}
                          href={evidence.source_url}
                          target="_blank"
                          rel="noreferrer"
                          className="underline hover:text-[var(--ink-primary)] break-all"
                        >
                          {evidence.source_name || '来源链接'} ↗
                        </a>
                      ))}
                  </div>
                </section>
              )}

              {/* 3. Default view: identity shortlist or true field conflicts */}
              {identityMode ? (
                <section aria-label="重点候选" className="space-y-2">
                  <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    我方 904 档案库中的疑似对应熊猫（请选择确认）
                  </h3>
                  <p className="text-[11.5px] text-[var(--ink-secondary)]">
                    以下档案均来自我方 904 档案库，确认后系统会将网页证据归入所选个体。
                  </p>
                  {shortlisted.length === 0 ? (
                    <p className="text-[12.5px] text-[var(--ink-secondary)]">
                      暂无可优先展示的候选说法，可在下方完整证据中核对。
                    </p>
                  ) : (
                    shortlisted.slice(0, 2).map((candidate, idx) => {
                      const hasPanda = Boolean(candidate.panda_id);
                      const profileLine = candidateProfileLine(candidate);
                      const isRecommended = candidate.badge === '推荐匹配';
                      const draft =
                        candidate.draft_rationale?.trim() || brief?.draft_rationale?.trim() || '';
                      return (
                        <article
                          key={candidate.panda_id ?? candidate.fact_id ?? idx}
                          className="p-3 border border-[var(--border-hairline)] rounded-[5px] space-y-1 text-[12.5px]"
                        >
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span className="font-medium text-[var(--ink-primary)]">
                              {hasPanda
                                ? candidate.name || '未命名档案'
                                : candidate.statement || '暂无可用候选说法'}
                              {hasPanda && candidate.studbook_id && (
                                <span className="font-mono-num text-[12px] text-[var(--ink-secondary)]">
                                  {' '}
                                  #{candidate.studbook_id}
                                </span>
                              )}
                            </span>
                            {candidate.badge ? (
                              <span
                                className={`px-1.5 py-0.5 rounded-[3px] border text-[11px] ${
                                  isRecommended
                                    ? 'border-[var(--status-update)] text-[var(--status-update)]'
                                    : 'border-[var(--border-hairline)] text-[var(--status-verify)]'
                                }`}
                              >
                                {candidate.badge}
                              </span>
                            ) : (
                              candidate.is_watched_site && (
                                <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] text-[11px] text-[var(--status-update)]">
                                  关注站点
                                </span>
                              )
                            )}
                          </div>
                          {hasPanda && (
                            <>
                              <p className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                                我方档案：{candidate.profile_summary?.trim() || profileLine || '底库资料有限'}
                              </p>
                              {candidate.compare_note && (
                                <p
                                  className={`text-[11.5px] ${
                                    candidate.compare_note.includes('⚠')
                                      ? 'text-[var(--status-conflict)]'
                                      : 'text-[var(--ink-secondary)]'
                                  }`}
                                >
                                  {candidate.compare_note}
                                </p>
                              )}
                              {!candidate.compare_note && candidate.reason && (
                                <p className="text-[var(--ink-secondary)]">{candidate.reason}</p>
                              )}
                            </>
                          )}
                          {!hasPanda && candidate.reason && (
                            <p className="text-[var(--ink-secondary)]">{candidate.reason}</p>
                          )}
                          {hasPanda ? (
                            identityUnbound &&
                            canWrite && (
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={() => {
                                  if (draft) setRationale(draft);
                                  void submitResolution('confirm_identity', {
                                    candidateId: candidate.panda_id ?? undefined,
                                    ...(draft ? { rationale: draft } : {}),
                                  });
                                }}
                                className="mt-1 px-2.5 py-1 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-60"
                              >
                                确认对应此档案
                              </button>
                            )
                          ) : (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                              {candidate.source_url ? (
                                <a
                                  href={candidate.source_url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="underline hover:text-[var(--ink-primary)] break-all"
                                >
                                  {candidate.source_name || '来源链接'} ↗
                                </a>
                              ) : (
                                <span>{candidate.source_name || '来源未注明'}</span>
                              )}
                              {formatEvidenceDate(candidate.published_on) && (
                                <span className="font-mono-num">
                                  {formatEvidenceDate(candidate.published_on)}
                                </span>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })
                  )}
                </section>
              ) : (
                <section aria-label="冲突字段对照" className="space-y-2">
                  <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    冲突字段对照（{primaryComparisons.length} 项）
                  </h3>
                  {primaryComparisons.length === 0 ? (
                    <p className="text-[12.5px] text-[var(--ink-secondary)]">
                      暂无可并排对照的字段，可在下方完整证据中核对。
                    </p>
                  ) : (
                    <div className="border border-[var(--border-hairline)] rounded-[5px] divide-y divide-[var(--border-hairline)]">
                      {primaryComparisons.map((item, idx) => {
                        const sources =
                          item.supporting_sources && item.supporting_sources.length > 0
                            ? item.supporting_sources
                            : [
                                {
                                  fact_id: item.fact_id,
                                  candidate_value: item.candidate_value,
                                  source_name: item.evidence.source_name,
                                  source_url: item.evidence.source_url,
                                  published_on: item.evidence.published_on,
                                  verbatim_quote: item.evidence.verbatim_quote,
                                  status: item.status,
                                },
                              ];
                        const sourceIds = new Set<string>();
                        return (
                          <div key={`${item.field_key}-${idx}`} className="p-3 space-y-1.5">
                            <div className="flex flex-wrap items-baseline justify-between gap-2">
                              <span className="font-medium text-[var(--ink-primary)]">
                                {item.field_label}
                              </span>
                              <span
                                className={`text-[11px] font-medium ${
                                  FIELD_STATUS_META[item.status]?.className ??
                                  FIELD_STATUS_META.conflict.className
                                }`}
                              >
                                {FIELD_STATUS_META[item.status]?.label ?? '冲突'}
                              </span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[12.5px]">
                              <p className="text-[var(--ink-secondary)] break-words">
                                <span className="text-[11px] font-medium">我方档案原值：</span>
                                {item.baseline_value || '（底库暂无记录）'}
                              </p>
                              <p className="text-[var(--ink-primary)] break-words">
                                <span className="text-[11px] font-medium">网页新发现：</span>
                                {item.candidate_value || '网页未提供该字段'}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                              <span>来源：</span>
                              {sources.map((source, sourceIdx) => {
                                const key = source.source_url || source.fact_id || `${sourceIdx}`;
                                if (sourceIds.has(key)) return null;
                                sourceIds.add(key);
                                return source.source_url ? (
                                  <a
                                    key={key}
                                    href={source.source_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="underline hover:text-[var(--ink-primary)] break-all"
                                  >
                                    {source.source_name || '来源链接'} ↗
                                  </a>
                                ) : (
                                  <span key={key}>{source.source_name || '来源未注明'}</span>
                                );
                              })}
                            </div>
                            {canWrite && pendingCard && (
                              <div className="flex flex-wrap items-center gap-3 pt-0.5">
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => {
                                    setAction('approve_candidate');
                                    setChosenStatement(item.candidate_value ?? '');
                                    void submitResolution('approve_candidate', {
                                      statement: item.candidate_value ?? null,
                                    });
                                  }}
                                  className="text-[11.5px] font-medium text-[var(--ink-primary)] underline underline-offset-2 disabled:opacity-45"
                                >
                                  选用此新值
                                </button>
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => {
                                    setAction('keep_baseline');
                                    void submitResolution('keep_baseline');
                                  }}
                                  className="text-[11.5px] text-[var(--ink-secondary)] underline underline-offset-2 hover:text-[var(--ink-primary)] disabled:opacity-45"
                                >
                                  保留原值
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* 4. Primary actions */}
              <section aria-label="AI 协同操作" className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  {identityMode ? (
                    <>
                      <button
                        type="button"
                        onClick={() => handleAskCopilot(currentCard)}
                        className="h-9 px-4 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                      >
                        询问 AI
                      </button>
                      {canWrite && pendingCard && (
                        <button
                          type="button"
                          disabled={rechecking || submitting}
                          onClick={() => void handleFollowUpRecheck()}
                          className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          {rechecking ? 'AI 正在继续核实…' : '交给 AI 继续核实'}
                        </button>
                      )}
                      {canWrite && pendingCard && (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void submitResolution('mark_uncertain')}
                          className="text-[12px] text-[var(--ink-secondary)] underline underline-offset-2 hover:text-[var(--ink-primary)] disabled:opacity-45"
                        >
                          无法确认，退回核实
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {canWrite && pendingCard && (
                        <button
                          type="button"
                          disabled={submitting || !recommendedStatement}
                          title={recommendedStatement ? '采纳 AI 建议的候选陈述' : '暂无可采纳的候选陈述'}
                          onClick={() => {
                            setAction('approve_candidate');
                            setChosenStatement(recommendedStatement);
                            void submitResolution('approve_candidate', {
                              statement: recommendedStatement,
                            });
                          }}
                          className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          采纳 AI 建议
                        </button>
                      )}
                      {canWrite && pendingCard && (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => {
                            setAction('keep_baseline');
                            void submitResolution('keep_baseline');
                          }}
                          className="h-9 px-4 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          保留数据库原值
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleAskCopilot(currentCard)}
                        className="h-9 px-4 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                      >
                        询问 AI
                      </button>
                    </>
                  )}
                </div>
                {!identityMode && pendingCard && (
                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                      裁决依据与理由（AI 预填，可直接采纳或改写）
                    </span>
                    <textarea
                      rows={2}
                      disabled={!canWrite || submitting}
                      value={rationale}
                      onChange={(event) => setRationale(event.target.value)}
                      placeholder="说明为何采信该来源或保留数据库原值…"
                      className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] resize-none disabled:bg-[var(--surface-subtle)]"
                    />
                    {rationalePrefilled && (
                      <span className="text-[11px] text-[var(--ink-secondary)]">
                        当前为 AI 预填依据，未改动提交将标记「AI 预填采纳」。
                      </span>
                    )}
                  </label>
                )}
                {!canWrite && !viewerOnly && (
                  <p className="text-[11.5px] text-[var(--ink-secondary)]">
                    当前账号无裁决权限，仅可查看。
                  </p>
                )}
              </section>

              {/* 5. Full details, collapsed by default */}
              <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
                <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] rounded-[5px]">
                  {identityMode
                    ? `查看完整候选及证据（${candidateCount} 份档案 · ${evidenceCount} 条证据）`
                    : `查看全部字段、时间线与证据（${fieldCount} 项字段 · ${evidenceCount} 条证据）`}
                </summary>
                <div className="border-t border-[var(--border-hairline)] p-3.5 space-y-5">
              {identityMode && excludedCandidates.length > 0 && (
                <section aria-label="已排除候选" className="space-y-1.5">
                  <h3 className="text-[13px] font-semibold text-[var(--ink-primary)]">
                    已排除候选（{excludedCandidates.length} 条）
                  </h3>
                  <ul className="space-y-1 text-[12px] text-[var(--ink-secondary)]">
                    {excludedCandidates.map((candidate, idx) => {
                      const label =
                        candidate.name || candidate.statement || '未命名候选';
                      const studbook = candidate.name && candidate.studbook_id
                        ? ` #${candidate.studbook_id}`
                        : '';
                      return (
                        <li
                          key={candidate.panda_id ?? candidate.fact_id ?? idx}
                          className="leading-relaxed"
                        >
                          <span className="text-[var(--ink-primary)]">
                            {label}
                            {studbook && <span className="font-mono-num">{studbook}</span>}
                          </span>
                          {candidate.reason ? ` — ${candidate.reason}` : ''}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              {!identityMode && secondaryComparisons.length > 0 && (
                <section aria-label="其余字段对照" className="space-y-1.5">
                  <h3 className="text-[13px] font-semibold text-[var(--ink-primary)]">
                    其余字段对照（{secondaryComparisons.length} 项）
                  </h3>
                  <ul className="divide-y divide-[var(--border-hairline)] border border-[var(--border-hairline)] rounded-[5px] text-[12px]">
                    {secondaryComparisons.map((item, idx) => (
                      <li
                        key={`${item.field_key}-${idx}`}
                        className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2"
                      >
                        <span className="font-medium text-[var(--ink-primary)]">
                          {item.field_label}
                        </span>
                        <span className="text-[var(--ink-secondary)]">
                          {item.baseline_value || '（底库暂无记录）'}
                        </span>
                        <span className="text-[var(--ink-secondary)]">→</span>
                        <span className="text-[var(--ink-primary)]">
                          {item.candidate_value || '网页未提供该字段'}
                        </span>
                        <span
                          className={`ml-auto text-[11px] ${
                            FIELD_STATUS_META[item.status]?.className ??
                            FIELD_STATUS_META.conflict.className
                          }`}
                        >
                          {FIELD_STATUS_META[item.status]?.label ?? '冲突'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {/* 5a. Identity candidate comparison table (identity cards only) */}
              {showCandidateTable && (
                <section aria-label="我方 904 档案库同名候选全表" className="space-y-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                      我方 904 档案库同名候选全表（{candidateCount} 条）
                    </h3>
                    {pendingCard && (
                      <span className="text-[12px] text-[var(--ink-secondary)]">
                        请从下表选定网页信息对应的个体
                      </span>
                    )}
                  </div>

                  {candidateCount === 0 ? (
                    <p className="text-[12.5px] text-[var(--ink-secondary)]">
                      底库中没有相近的候选档案，请核对证据后选择「无法确认，退回核实」。
                    </p>
                  ) : (
                    <div className="border border-[var(--border-hairline)] rounded-[5px] overflow-hidden">
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-[12.5px]">
                          <thead>
                            <tr className="bg-[var(--surface-subtle)] text-left text-[12px] text-[var(--ink-secondary)]">
                              <th className="px-3 py-2 font-medium w-[48px]">选择</th>
                              <th className="px-3 py-2 font-medium">姓名</th>
                              <th className="px-3 py-2 font-medium w-[92px]">谱系号</th>
                              <th className="px-3 py-2 font-medium w-[64px]">性别</th>
                              <th className="px-3 py-2 font-medium w-[110px]">出生日期</th>
                              <th className="px-3 py-2 font-medium">现居地</th>
                              <th className="px-3 py-2 font-medium w-[92px] text-right">生平</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-hairline)]">
                            {currentCard.candidate_baselines.map((candidate) => {
                              const checked = candidatePandaId === candidate.id;
                              const expanded = expandedBioIds.includes(candidate.id);
                              const chosen =
                                currentCard.chosen_panda_id === candidate.id &&
                                currentCard.status === 'resolved';
                              return (
                                <Fragment key={candidate.id}>
                                  <tr
                                    onClick={(event) => {
                                      if (!canSelectCandidate) return;
                                      if (
                                        (event.target as HTMLElement).closest(
                                          'button, a, input, select',
                                        )
                                      ) {
                                        return;
                                      }
                                      setCandidatePandaId(candidate.id);
                                    }}
                                    className={`align-top transition-colors ${
                                      checked
                                        ? 'bg-[var(--surface-selected)]'
                                        : 'hover:bg-[var(--surface-hover)]'
                                    } ${canSelectCandidate ? 'cursor-pointer' : ''}`}
                                  >
                                    <td className="px-3 py-2.5">
                                      <input
                                        type="radio"
                                        name={`candidate-baseline-${currentCard.id}`}
                                        aria-label={`选择 ${candidate.name || '候选档案'}`}
                                        disabled={!canSelectCandidate}
                                        checked={checked}
                                        onChange={() => setCandidatePandaId(candidate.id)}
                                        className="accent-[var(--ink-primary)]"
                                      />
                                    </td>
                                    <td className="px-3 py-2.5">
                                      <span className="font-medium text-[var(--ink-primary)]">
                                        {candidate.name || '未命名'}
                                      </span>
                                      {chosen && (
                                        <span className="ml-2 text-[11px] font-medium text-[var(--status-update)]">
                                          已确认
                                        </span>
                                      )}
                                    </td>
                                    <td className="px-3 py-2.5 font-mono-num text-[var(--ink-secondary)]">
                                      {candidate.studbook_id || '—'}
                                    </td>
                                    <td className="px-3 py-2.5 text-[var(--ink-secondary)]">
                                      {candidate.gender || '—'}
                                    </td>
                                    <td className="px-3 py-2.5 font-mono-num text-[var(--ink-secondary)]">
                                      {candidate.birth_date || '—'}
                                    </td>
                                    <td className="px-3 py-2.5 text-[var(--ink-secondary)]">
                                      {candidate.current_location || '—'}
                                    </td>
                                    <td className="px-3 py-2.5 text-right">
                                      <button
                                        type="button"
                                        aria-expanded={expanded}
                                        onClick={() => toggleBio(candidate.id)}
                                        className="text-[12px] text-[var(--ink-secondary)] underline underline-offset-2 hover:text-[var(--ink-primary)]"
                                      >
                                        {expanded ? '收起生平' : '展开生平'}
                                      </button>
                                    </td>
                                  </tr>
                                  {expanded && (
                                    <tr className="bg-[var(--surface-subtle)]">
                                      <td colSpan={7} className="px-4 py-3 space-y-1.5">
                                        <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                                          <span className="font-medium text-[var(--ink-primary)]">
                                            原始生平：
                                          </span>
                                          {candidate.summary || '暂无生平记录'}
                                        </p>
                                        <p className="text-[11.5px] text-[var(--ink-secondary)]">
                                          <span className="font-medium">旧 ID：</span>
                                          <span className="font-mono-num">
                                            {candidate.legacy_panda_id ?? candidate.id}
                                          </span>
                                        </p>
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Identity action bar directly below the table */}
                  {pendingCard && canWrite && (
                    <div className="space-y-3 pt-1">
                      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        <p className="text-[12.5px] text-[var(--ink-secondary)]">
                          已选档案：
                          {selectedCandidate ? (
                            <span className="font-medium text-[var(--ink-primary)]">
                              {selectedCandidate.name || '未命名'}
                              {selectedCandidate.studbook_id
                                ? ` · 谱系号 ${selectedCandidate.studbook_id}`
                                : ''}
                            </span>
                          ) : (
                            '尚未选择，请先在上表勾选一行'
                          )}
                        </p>
                        {candidateCount > 0 && (
                          <label className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                            <span>确认时同步采纳（可选）</span>
                            <select
                              disabled={submitting}
                              value={chosenStatement}
                              onChange={(event) => setChosenStatement(event.target.value)}
                              className="h-8 max-w-[320px] px-2 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[12.5px] focus:border-[var(--ink-primary)] focus:outline-none disabled:bg-[var(--surface-subtle)]"
                            >
                              <option value="">不应用证据，仅确认身份</option>
                              {currentCard.competing_evidences.map((evidence, idx) => (
                                <option key={evidence.fact_id} value={evidence.statement}>
                                  候选 {idx + 1}：{evidence.statement}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>

                      <label className="block space-y-1">
                        <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                          裁决依据与理由（必填）
                        </span>
                        <textarea
                          rows={2}
                          disabled={submitting}
                          value={rationale}
                          onChange={(event) => setRationale(event.target.value)}
                          placeholder="说明为何确认该个体（如核对谱系号、出生、现居地等线索）…"
                          className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] resize-none disabled:bg-[var(--surface-subtle)]"
                        />
                      </label>

                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void submitResolution('mark_uncertain')}
                          className="h-9 px-4 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          无法确认，退回核实
                        </button>
                        {candidateCount > 0 && (
                          <button
                            type="button"
                            disabled={submitting || !candidatePandaId}
                            title={candidatePandaId ? '确认所选个体并完成本卡审核' : '请先勾选一条候选档案'}
                            onClick={() => void submitResolution('confirm_identity')}
                            className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
                          >
                            {submitting ? '正在提交确认…' : '确认对应此档案'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* 4. Field comparison table (identity cards only; conflict cards already show the comparison above) */}
              {identityMode && fieldCount > 0 && (
                <section aria-label="网页信息与我方档案对比" className="space-y-2.5">
                  <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    网页信息与我方档案对比（{fieldCount} 项）
                  </h3>
                  {identityUnbound && pendingCard && (
                    <p className="text-[12px] text-[var(--ink-secondary)]">
                      请先在上方选定并确认对应档案；身份确认即完成本卡审核，字段对照仅供核对参考。
                    </p>
                  )}
                  <div className="border border-[var(--border-hairline)] rounded-[5px] overflow-hidden">
                    <table className="w-full border-collapse text-[12.5px]">
                      <thead>
                        <tr className="bg-[var(--surface-subtle)] text-left text-[12px] text-[var(--ink-secondary)]">
                          <th className="px-3 py-2 font-medium w-[22%]">更新字段</th>
                          <th className="px-3 py-2 font-medium w-[30%]">
                            我方档案原值
                            {identityPreviewCandidate && (
                              <span className="ml-1 font-normal">
                                （{identityPreviewCandidate.name || '已选档案'}）
                              </span>
                            )}
                          </th>
                          <th className="px-3 py-2 font-medium">网页新发现信息</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-hairline)]">
                        {currentCard.field_comparisons.map((item, idx) => {
                          const fieldStatus = FIELD_STATUS_META[item.status] ?? FIELD_STATUS_META.conflict;
                          const evidence = item.fact_id
                            ? currentCard.competing_evidences.find(
                                (ev) => ev.fact_id === item.fact_id,
                              ) ?? null
                            : null;
                          const previewValue = identityPreviewCandidate
                            ? candidateFieldValue(identityPreviewCandidate, item.field_key)
                            : null;
                          const baselineDisplay = previewValue || item.baseline_value;
                          const baselineFallback = !identityMode
                            ? '（底库暂无记录）'
                            : identityPreviewCandidate
                              ? '底库暂缺'
                              : '选定上方档案后显示';
                          return (
                            <tr key={`${item.field_key}-${item.fact_id ?? idx}`} className="align-top">
                              <td className="px-3 py-2.5 space-y-1">
                                <div className="font-medium text-[var(--ink-primary)]">
                                  {item.field_label}
                                </div>
                                <span className={`text-[11px] font-medium ${fieldStatus.className}`}>
                                  {fieldStatus.label}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-[var(--ink-secondary)] break-words">
                                {baselineDisplay || baselineFallback}
                              </td>
                              <td className="px-3 py-2.5 space-y-1.5">
                                <div className="text-[var(--ink-primary)] break-words">
                                  {item.candidate_value || '网页未提供该字段'}
                                </div>
                                {(item.evidence.source_name || item.evidence.source_url) && (
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--ink-secondary)]">
                                    <span>依据：</span>
                                    {item.evidence.source_url ? (
                                      <a
                                        href={item.evidence.source_url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="underline hover:text-[var(--ink-primary)] break-all"
                                      >
                                        {item.evidence.source_name || '来源链接'} ↗
                                      </a>
                                    ) : (
                                      <span>{item.evidence.source_name}</span>
                                    )}
                                    {formatEvidenceDate(item.evidence.published_on) && (
                                      <span className="font-mono-num">
                                        {formatEvidenceDate(item.evidence.published_on)}
                                      </span>
                                    )}
                                  </div>
                                )}
                                {canWrite &&
                                  currentCard.status === 'pending' &&
                                  evidence &&
                                  !identityUnbound && (
                                    <div className="flex flex-wrap items-center gap-3 pt-0.5">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setAction('approve_candidate');
                                          setChosenStatement(evidence.statement);
                                        }}
                                        className="text-[11.5px] font-medium text-[var(--ink-primary)] underline underline-offset-2"
                                      >
                                        选用此新值
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setAction('keep_baseline')}
                                        className="text-[11.5px] text-[var(--ink-secondary)] underline underline-offset-2 hover:text-[var(--ink-primary)]"
                                      >
                                        保留原值
                                      </button>
                                    </div>
                                  )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* 5. 新增历史事件候选（时间线） */}
              {sortedTimelineEvents.length > 0 && (
                <section aria-label="新增历史事件候选" className="space-y-2.5">
                  <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    新增历史事件候选（{sortedTimelineEvents.length} 条）
                  </h3>
                  <ol className="relative border-l border-[var(--border-hairline)] ml-2 space-y-3.5 pl-5">
                    {sortedTimelineEvents.map((event, idx) => (
                      <li key={`${event.fact_id ?? idx}`} className="relative">
                        <span className="absolute -left-[27px] top-0.5 w-4 h-4 rounded-full border border-[var(--border-hairline)] bg-white text-[10px] font-mono-num flex items-center justify-center text-[var(--ink-secondary)]">
                          {idx + 1}
                        </span>
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="font-mono-num text-[12px] font-medium text-[var(--ink-primary)]">
                            {formatEvidenceDate(event.event_time)
                              ? `${event.date_kind === 'collected' ? '采集日期：' : ''}${formatEvidenceDate(event.event_time)}`
                              : '日期暂缺'}
                          </span>
                          <span className="text-[12.5px] text-[var(--ink-primary)]">
                            {event.statement || '暂无事件描述'}
                          </span>
                        </div>
                        {(event.evidence.source_name || event.evidence.source_url) && (
                          <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
                            {event.evidence.source_url ? (
                              <a
                                href={event.evidence.source_url}
                                target="_blank"
                                rel="noreferrer"
                                className="underline hover:text-[var(--ink-primary)] break-all"
                              >
                                {event.evidence.source_name || '来源'} ↗
                              </a>
                            ) : (
                              <span>{event.evidence.source_name}</span>
                            )}
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              {/* 6. 证据来源与默认折叠的外文原文 */}
              <section aria-label="证据来源与原文追溯" className="space-y-2.5">
                <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  证据来源与原文追溯（{evidenceCount} 条）
                </h3>
                {evidenceCount === 0 ? (
                  <p className="text-[12.5px] text-[var(--ink-secondary)]">暂无并列证据记录。</p>
                ) : (
                  <>
                    <ul className="space-y-1">
                      {currentCard.competing_evidences.map((ev, idx) => (
                        <li
                          key={ev.fact_id}
                          className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]"
                        >
                          <span className="text-[var(--ink-secondary)]">
                            证据来源 {idx + 1}：
                          </span>
                          <a
                            href={ev.source_url}
                            target="_blank"
                            rel="noreferrer"
                            className="font-medium text-[var(--ink-primary)] underline underline-offset-2 break-all"
                          >
                            {ev.source_name || '来源链接'} ↗
                          </a>
                          <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                            {formatEvidenceDate(ev.published_on ?? ev.observed_on) || '来源未注明发布日期'}
                          </span>
                          {ev.is_watched_site && (
                            <span className="px-1.5 py-0.5 border border-[var(--border-hairline)] rounded-[3px] text-[11px] text-[var(--status-update)]">
                              关注站点
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>

                    <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
                      <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] rounded-[5px]">
                        查看外文证据原文（{evidenceCount} 条逐字引文）
                      </summary>
                      <div className="border-t border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                        {currentCard.competing_evidences.map((ev, idx) => (
                          <article key={ev.fact_id} className="p-3.5 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-[12.5px] text-[var(--ink-primary)]">
                                候选 {idx + 1} · {ev.source_name}
                              </span>
                              <EvidenceTierBadge tier={ev.evidence_tier} />
                            </div>
                            <p className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                              {ev.statement}
                            </p>
                            <blockquote className="pl-3 border-l-2 border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)] leading-relaxed break-words">
                              「{ev.verbatim_quote}」
                            </blockquote>
                            <SemanticTimeBadges
                              eventTime={ev.event_time}
                              validFrom={ev.valid_from}
                              publishedAt={ev.published_at}
                              publishedOn={ev.published_on}
                            />
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)]">
                              <a
                                href={ev.source_url}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono-num underline hover:text-[var(--ink-primary)] break-all"
                              >
                                {ev.source_url}
                              </a>
                              <span className="font-mono-num shrink-0">
                                观测日期：{formatEvidenceDate(ev.observed_on) || '未记录'}
                              </span>
                            </div>
                          </article>
                        ))}
                      </div>
                    </details>
                  </>
                )}
                {currentCard.agent_trace && <AgentTraceDetails trace={currentCard.agent_trace} />}
              </section>
                </div>
              </details>

              {/* 7. 已裁决审计 / 非身份卡片的直接裁决表单 */}
              {currentCard.status === 'resolved' ? (
                <section className="p-4 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] space-y-1.5">
                  <div className="font-semibold text-[var(--status-update)]">
                    已完成人工裁决：
                    {currentCard.resolution_action
                      ? ACTION_LABELS[currentCard.resolution_action]
                      : '已处理'}
                  </div>
                  {chosenCandidate && (
                    <p className="text-[13px] text-[var(--ink-primary)]">
                      确认个体：{chosenCandidate.name || '未命名'}
                      {chosenCandidate.studbook_id
                        ? `（谱系号 ${chosenCandidate.studbook_id}）`
                        : ''}
                    </p>
                  )}
                  {currentCard.chosen_statement && (
                    <p className="text-[13px] text-[var(--ink-primary)]">
                      采信陈述：{currentCard.chosen_statement}
                    </p>
                  )}
                  <p className="text-[12.5px] text-[var(--ink-secondary)]">
                    裁决理由：{currentCard.rationale || '—'} · 裁决人：
                    {currentCard.resolved_by || '—'}
                  </p>
                </section>
              ) : identityUnbound ? null : (
                <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
                  <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] rounded-[5px]">
                    人工处理（备用）：直接填写裁决表单
                  </summary>
                <form
                  onSubmit={handleResolve}
                  className="p-4 border-t border-[var(--border-hairline)] bg-white space-y-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold">人工裁决</h3>
                    {!canWrite && (
                      <span className="text-[12px] text-[var(--ink-secondary)]">
                        只读账号仅支持查看
                      </span>
                    )}
                  </div>

                  <div
                    className="space-y-1.5"
                    role="radiogroup"
                    aria-label="个体审核裁决动作"
                  >
                    {decisionOptions.map((opt) => (
                      <label
                        key={opt.key}
                        className="flex items-start gap-2 cursor-pointer text-[12.5px]"
                      >
                        <input
                          type="radio"
                          name="conflict-resolution-action"
                          disabled={!canWrite || submitting}
                          checked={action === opt.key}
                          onChange={() => setAction(opt.key)}
                          className="mt-0.5 accent-[var(--ink-primary)]"
                        />
                        <span>
                          <span className="font-medium text-[var(--ink-primary)]">{opt.label}</span>
                          <span className="ml-2 text-[11.5px] text-[var(--ink-secondary)]">
                            {opt.hint}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>

                  {action === 'approve_candidate' && (
                    <div className="space-y-1.5" role="radiogroup" aria-label="采信陈述选择">
                      <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                        采信陈述（将进入待发布队列）
                      </span>
                      {currentCard.competing_evidences.length === 0 ? (
                        <p className="text-[12px] text-[var(--ink-secondary)]">
                          暂无可采信的候选陈述。
                        </p>
                      ) : (
                        currentCard.competing_evidences.map((ev, idx) => (
                          <label
                            key={ev.fact_id}
                            className="flex items-start gap-2 cursor-pointer text-[12.5px]"
                          >
                            <input
                              type="radio"
                              name="chosen-statement"
                              disabled={!canWrite || submitting}
                              checked={chosenStatement === ev.statement}
                              onChange={() => setChosenStatement(ev.statement)}
                              className="mt-0.5 accent-[var(--ink-primary)]"
                            />
                            <span>
                              <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                                候选 {idx + 1}
                              </span>
                              <span className="ml-2 text-[var(--ink-primary)]">{ev.statement}</span>
                              <span className="ml-2 text-[11.5px] text-[var(--ink-secondary)]">
                                （{ev.source_name}）
                              </span>
                            </span>
                          </label>
                        ))
                      )}
                    </div>
                  )}

                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                      人工裁决依据与理由（必填）
                    </span>
                    <textarea
                      rows={2}
                      disabled={!canWrite || submitting}
                      value={rationale}
                      onChange={(event) => setRationale(event.target.value)}
                      placeholder="说明为何采信该来源、保留旧值或需进一步查证…"
                      className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] resize-none disabled:bg-[var(--surface-subtle)]"
                    />
                  </label>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={!canWrite || submitting}
                      title={canWrite ? '提交个体审核裁决' : '只读账号仅支持查看'}
                      className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      {submitting ? '正在提交裁决…' : '提交裁决'}
                    </button>
                  </div>
                </form>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
