import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  BookmarkCheck,
  Bot,
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  Inbox,
  Loader2,
  MessageSquareText,
  PawPrint,
  Pencil,
  SendHorizontal,
  Sparkles,
  X,
} from 'lucide-react';

import {
  AdminLoginGate,
  AdminPageHeader,
  AdminShell,
  ReadonlyNotice,
  formatDate,
} from '@/components/admin/AdminShell';
import { ReviewAssistantPanel, type ReviewPanelMode } from '@/components/admin/ReviewAssistantPanel';
import { PublicContributionReviewPanel } from '@/components/PublicContributionReviewPanel';
import { PublicInteractionReviewPanel } from '@/components/PublicInteractionReviewPanel';
import { cleanAnalysisReason } from '@/components/ResearchConflictsView';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { publicCopy, sanitizePublicCopy } from '@/lib/publicCopy';
import {
  EXPERIENCE_SCOPES,
  buildExperienceDraftFromCard,
  readLocalExperienceRules,
  saveExperienceRuleToBackend,
  upsertLocalExperienceRule,
  type ExperienceDraft,
  type ExperienceScope,
  type LocalExperienceRule,
} from '@/lib/reviewExperienceBridge';
import {
  isExperienceBackendFallback,
  listBackendExperiences,
} from '@/lib/opsExperienceBridge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { getApiBaseUrl } from '@/services/config';
import { ApiClientError } from '@/services/httpWorkbenchRepository';
import { researchApi } from '@/services/researchApi';
import { canAccessOfficialScope, canWriteReviewActions, isViewerRole, useSessionStore } from '@/services/sessionStore';
import type {
  CopilotChatResponse,
  CopilotSuggestedAction,
  ResearchConflictEvidence,
  ResearchConflictResolutionAction,
  ResearchReviewCard,
} from '@/types/research';
import type { NavigateOptions, WorkbenchRoute } from '@/types/verification';

interface AdminReviewPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
  initialConflictId?: string;
}

interface EvidenceView {
  id: string;
  statement: string;
  quote: string;
  sourceName: string;
  sourceUrl: string;
  publishedOn: string | null;
  evidenceTier: ResearchConflictEvidence['evidence_tier'];
  trustTier: ResearchConflictEvidence['trust_tier'];
  isWatchedSite: boolean;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  response?: CopilotChatResponse;
}

const RECHECK_STOP_LABELS: Record<string, string> = {
  evidence_sufficient: '证据已足够',
  diminishing_returns: '未再找到可用的新证据',
  round_limit: '达到补检轮次上限',
  budget_exhausted: '补检预算已用尽',
  ai_budget_exceeded: '本月 AI 预算已用尽',
  mock_schema_fallback: '模型未能完成研判，已使用规则核对',
};

function assistantError(error: unknown, fallback: string): string {
  if (!(error instanceof ApiClientError)) return fallback;
  if (error.code === 'ai_unconfigured') return 'AI 服务尚未配置，请管理员在系统设置中配置模型后重试。';
  if (error.code === 'ai_budget_exceeded') return '本月 AI 预算已达上限，请调整预算后重试。';
  if (error.code === 'research_conflict_already_resolved') return '该条目已处理完成，仅待审核记录支持联网补充检索。';
  if (error.status === 403) return '当前账号为只读权限，无法发起联网补充检索。';
  if (error.status === 0) return '暂时无法连接工作台服务，请检查连接后重试。';
  return fallback;
}

const CATEGORY_QUESTIONS: Record<string, (name: string) => string> = {
  location: (name) => `${name}现在住在哪里？`,
  gender: (name) => `${name}的性别记录要更正吗？`,
  birth: (name) => `${name}的出生日期要更新吗？`,
  identity: (name) => `${name}对应的是哪一条档案？`,
  kinship: (name) => `${name}的这条亲属关系需要补充吗？`,
  event: (name) => `${name}的这条最新动态要写进百科吗？`,
  other: (name) => `${name}的这条新信息需要采纳吗？`,
};

const CATEGORY_LABELS: Record<string, string> = {
  location: '现居地',
  gender: '性别',
  birth: '出生日期',
  identity: '身份',
  kinship: '亲属关系',
  event: '事件',
  other: '事实',
};

const CONFLICT_LABELS: Record<string, string> = {
  identity_mismatch: '身份待确认',
  baseline_conflict: '记录不一致',
  multi_source_competing: '多来源说法不同',
  redline_mandatory_review: '需人工复核',
};

const ACTION_NOTICES: Record<string, string> = {
  approve_candidate: '已采纳建议，记录已更新并进入待发布列表。',
  keep_baseline: '已保留原记录，这条信息不会再打扰你。',
  mark_uncertain: '已标记为暂时无法确认，留待后续核实。',
  confirm_identity: '已确认对应个体，相关证据会进入后续发布审核。',
};

const TIER_WEIGHT: Record<string, number> = { A_official: 0, B_media: 1, C_community: 2 };

function evidenceWeight(item: EvidenceView): number {
  if (item.trustTier && TIER_WEIGHT[item.trustTier] !== undefined) {
    return TIER_WEIGHT[item.trustTier];
  }
  if (item.evidenceTier === 'A_verified') return 0;
  if (item.evidenceTier === 'B_inferred') return 1;
  return 2;
}

function sourceTierLabel(item: EvidenceView): string {
  if (item.trustTier === 'A_official') return 'A 类 · 官方权威';
  if (item.trustTier === 'B_media') return 'B 类 · 媒体补充';
  if (item.trustTier === 'C_community') return 'B 类 · 民间补充';
  if (item.evidenceTier === 'A_verified') return '已验证原文';
  return '参考来源';
}

function buildEvidence(card: ResearchReviewCard | null): EvidenceView[] {
  if (!card) return [];
  const items: EvidenceView[] = (card.competing_evidences ?? []).map((item) => ({
    id: item.fact_id,
    statement: item.statement,
    quote: item.verbatim_quote,
    sourceName: item.source_name,
    sourceUrl: item.source_url,
    publishedOn: item.published_on,
    evidenceTier: item.evidence_tier,
    trustTier: item.trust_tier,
    isWatchedSite: item.is_watched_site,
  }));
  if (!items.length) {
    (card.field_comparisons ?? []).forEach((comparison) => {
      const evidence = comparison.evidence;
      if (!evidence.source_name && !evidence.verbatim_quote) return;
      items.push({
        id: comparison.fact_id ?? comparison.field_key,
        statement: comparison.candidate_value ?? '',
        quote: evidence.verbatim_quote ?? '',
        sourceName: evidence.source_name ?? '',
        sourceUrl: evidence.source_url ?? '',
        publishedOn: evidence.published_on,
        evidenceTier: 'C_unverified',
        trustTier: null,
        isWatchedSite: false,
      });
    });
  }
  return items.sort((left, right) => {
    const tierDiff = evidenceWeight(left) - evidenceWeight(right);
    if (tierDiff !== 0) return tierDiff;
    if (left.isWatchedSite !== right.isWatchedSite) return left.isWatchedSite ? -1 : 1;
    return String(right.publishedOn ?? '').localeCompare(String(left.publishedOn ?? ''));
  });
}

function lifeStatus(card: ResearchReviewCard | null) {
  if (!card?.panda_death_date) return { label: '档案未记载去世日期', tone: 'muted' as const };
  return { label: `已故 · ${formatDate(card.panda_death_date)}`, tone: 'amber' as const };
}

function shortText(value: string, limit = 46): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}

function safeUrl(value?: string | null): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}

function PandaAvatar({ name, photoUrl }: { name?: string | null; photoUrl?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!photoUrl || failed) {
    return (
      <span className="bg-[#F1F5F9] text-[#1E3A5F] flex size-12 shrink-0 items-center justify-center rounded-xl">
        <PawPrint className="size-6" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="bg-[#F1F5F9] flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl">
      <img
        src={`${getApiBaseUrl()}${photoUrl}`}
        alt={name ? `${name} 的档案照片` : '熊猫档案照片'}
        className="size-full object-cover"
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </span>
  );
}



function buildQuestion(card: ResearchReviewCard): string {
  const name = card.panda_name || '这只熊猫';
  const builder = CATEGORY_QUESTIONS[card.category] ?? CATEGORY_QUESTIONS.other;
  return builder(name);
}

export function AdminReviewPage({
  onNavigate,
  initialConflictId,
}: AdminReviewPageProps) {
  const { auth, health } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const viewerOnly = health?.mirrorReadOnly || isViewerRole(auth.user);
  const canReview = canWriteReviewActions(auth.user) && !viewerOnly;
  const canChat =
    canAccessOfficialScope(auth.user) ||
    Boolean(health?.demoOpenReadonly) ||
    Boolean(health?.demoFullExperience);

  const [pending, setPending] = useState<ResearchReviewCard[]>([]);
  const [handled, setHandled] = useState<ResearchReviewCard[]>([]);
  const [activeTab, setActiveTab] = useState<'pending' | 'handled' | 'contributions' | 'interactions'>('pending');
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [rationale, setRationale] = useState('');
  const [rationaleTouched, setRationaleTouched] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<ReviewPanelMode>('minimized');
  const lastOpenMode = useRef<Exclude<ReviewPanelMode, 'minimized'>>('docked');
  const [handledPanelId, setHandledPanelId] = useState('');
  const [drawerTab, setDrawerTab] = useState('evidence');
  const [evidenceIndex, setEvidenceIndex] = useState(0);
  const [selectedCandidateId, setSelectedCandidateId] = useState('');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const chatRevision = useRef(0);
  const chatList = useRef<HTMLDivElement>(null);
  const [rechecking, setRechecking] = useState(false);
  const [experienceDraft, setExperienceDraft] = useState<ExperienceDraft | null>(null);
  const [experienceEditing, setExperienceEditing] = useState(false);
  const [experienceTitle, setExperienceTitle] = useState('');
  const [experienceRule, setExperienceRule] = useState('');
  const [experienceScope, setExperienceScope] = useState<ExperienceScope>('事实核验 · 审核 Agent');
  const [savedExperienceId, setSavedExperienceId] = useState('');
  const [experienceSync, setExperienceSync] = useState<'backend' | 'local' | ''>('');
  const [experienceBackendVersion, setExperienceBackendVersion] = useState<number | undefined>(undefined);
  const [experienceSaving, setExperienceSaving] = useState(false);
  const experienceConflictRef = useRef('');

  const loadRevision = useRef(0);
  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    const [pendingCards, handledCards] = await Promise.all([
      researchApi.listReviewCards('pending'),
      researchApi.listReviewCards('resolved'),
    ]);
    if (revision !== loadRevision.current) return;
    setPending(pendingCards.map((card) => sanitizePublicCopy(card)));
    setHandled(handledCards.map((card) => sanitizePublicCopy(card)));
    setSelectedId((previous) =>
      pendingCards.some((card) => card.id === previous) ? previous : (pendingCards[0]?.id ?? ''),
    );
  }, []);

  useEffect(() => {
    if (!canRead) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError('');
    load()
      .catch((err: Error) => {
        if (active) setError(err.message || '读取待审核信息失败，请稍后重试。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      loadRevision.current += 1;
    };
  }, [canRead, load]);

  useEffect(() => {
    setSelectedId(initialConflictId ?? '');
  }, [initialConflictId]);

  const current = useMemo(
    () => pending.find((card) => card.id === selectedId) ?? pending[0] ?? null,
    [pending, selectedId],
  );
  const identityMode = current?.state_mode === 'identity_insufficient' ||
    (current?.conflict_type === 'identity_mismatch' && !current?.panda_id);
  const activePanelCard = handled.find((card) => card.id === handledPanelId) ?? current;
  const evidences = useMemo(() => buildEvidence(activePanelCard), [activePanelCard]);
  const selectedEvidence = evidences[Math.min(evidenceIndex, Math.max(0, evidences.length - 1))] ?? null;
  const primaryComparison =
    (current?.field_comparisons ?? []).find((item) => item.status !== 'match') ??
    current?.field_comparisons?.[0] ??
    null;
  const fieldLabel = primaryComparison?.field_label ?? CATEGORY_LABELS[current?.category ?? 'other'] ?? '事实';
  const baselineText =
    primaryComparison?.baseline_value || current?.baseline_summary || '暂无记录';
  const recommendedStatement =
    current?.review_brief?.recommended_statement ||
    current?.shortlisted_candidates?.[0]?.statement ||
    null;
  const proposedText =
    (identityMode ? current?.shortlisted_candidates?.[0]?.statement : null) ||
    recommendedStatement ||
    primaryComparison?.candidate_value ||
    current?.review_brief?.web_clue_summary ||
    '暂无明确建议';
  const question = current ? buildQuestion(current) : '';
  const aiReason = current
    ? current.review_brief?.summary || cleanAnalysisReason(current.analysis_reason)
    : '';
  const topSource = buildEvidence(current)[0] ?? null;
  const life = lifeStatus(current);
  const candidates = current?.candidate_baselines ?? [];
  const chosenCandidate =
    candidates.find((item) => item.id === selectedCandidateId) ?? null;

  useEffect(() => {
    if (!current) {
      setRationale('');
      setRationaleTouched(false);
      setSelectedCandidateId('');
      return;
    }
    setRationale(current.review_brief?.draft_rationale?.trim() || '对照原文与底库记录后人工确认。');
    setRationaleTouched(false);
    setSelectedCandidateId('');
    setNoteOpen(false);
  }, [current?.id]);

  useEffect(() => {
    setHandledPanelId('');
  }, [selectedId]);

  useEffect(() => {
    setChatBusy(false);
    setRechecking(false);
    setChatMessages([]);
    setChatInput('');
    setEvidenceIndex(0);
    return () => { chatRevision.current += 1; };
  }, [activePanelCard?.id]);

  useEffect(() => {
    const list = chatList.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [chatMessages, chatBusy, rechecking, drawerTab, panelMode]);

  const changePanelMode = (mode: ReviewPanelMode) => {
    if (mode !== 'minimized') lastOpenMode.current = mode;
    setPanelMode(mode);
  };

  const selectCard = (id: string) => {
    setHandledPanelId('');
    setSelectedId(id);
  };

  const openDrawer = (card: ResearchReviewCard | null, tab?: 'evidence' | 'assistant') => {
    setHandledPanelId(card?.status === 'resolved' ? card.id : '');
    setDrawerTab(tab ?? 'evidence');
    changePanelMode(lastOpenMode.current);
  };

  const openExperienceDraft = (
    card: ResearchReviewCard,
    action: ResearchConflictResolutionAction | null,
    rationaleText?: string | null,
  ) => {
    if (!canReview) return;
    const comparison =
      (card.field_comparisons ?? []).find((item) => item.status !== 'match') ??
      card.field_comparisons?.[0];
    const draft = buildExperienceDraftFromCard({
      id: card.id,
      panda_name: card.panda_name,
      studbook_id: card.studbook_id,
      category: card.category,
      conflict_type: card.conflict_type,
      action,
      rationale: rationaleText ?? card.rationale,
      field_label: comparison?.field_label,
    });
    setExperienceDraft(draft);
    setExperienceTitle(draft.title);
    setExperienceRule(draft.rule);
    setExperienceScope(draft.scope);
    setExperienceEditing(false);
    experienceConflictRef.current = card.id;
    const existing = readLocalExperienceRules().find(
      (item) => item.conflictId === card.id && item.status === 'confirmed',
    );
    setSavedExperienceId(existing?.id ?? '');
    setExperienceSync(existing ? 'local' : '');
    setExperienceBackendVersion(undefined);
    if (auth.user) {
      listBackendExperiences({ status: 'confirmed' })
        .then((items) => {
          if (experienceConflictRef.current !== card.id) return;
          const persisted = items.find((item) => item.conflictId === card.id);
          if (!persisted) return;
          setSavedExperienceId(persisted.id);
          setExperienceSync('backend');
          setExperienceBackendVersion(persisted.version);
        })
        .catch(() => {
          // Backend lookup is best-effort; the draft still works offline.
        });
    }
  };

  const persistExperience = async (title: string, rule: string, scope: ExperienceScope) => {
    if (!experienceDraft || experienceSaving) return;
    const now = new Date().toISOString();
    const previous = readLocalExperienceRules().find(
      (item) => item.conflictId === experienceDraft.conflictId && item.status === 'confirmed',
    );
    const normalizedTitle = title.trim() || experienceDraft.title;
    const normalizedRule = rule.trim() || experienceDraft.rule;
    setExperienceSaving(true);
    setError('');
    try {
      const saved = await saveExperienceRuleToBackend({
        experienceId: experienceSync === 'backend' ? savedExperienceId : undefined,
        expectedVersion: experienceSync === 'backend' ? experienceBackendVersion : undefined,
        title: normalizedTitle,
        rule: normalizedRule,
        scope,
        sourceLabel: experienceDraft.sourceLabel,
        conflictId: experienceDraft.conflictId,
        pandaName: experienceDraft.pandaName,
        studbookId: experienceDraft.studbookId,
        actionType: experienceDraft.actionType,
        reviewer: auth.user?.username,
      });
      setSavedExperienceId(saved.id);
      setExperienceBackendVersion(saved.version);
      setExperienceSync('backend');
      setExperienceEditing(false);
    } catch (err) {
      if (!isExperienceBackendFallback(err)) {
        setError(err instanceof Error ? err.message : '保存经验到后端策略库失败，请稍后重试。');
        return;
      }
      const saved: LocalExperienceRule = {
        id: previous?.id ?? `experience_${experienceDraft.conflictId}`,
        title: normalizedTitle,
        rule: normalizedRule,
        scope,
        sourceLabel: experienceDraft.sourceLabel,
        conflictId: experienceDraft.conflictId,
        ...(experienceDraft.pandaName ? { pandaName: experienceDraft.pandaName } : {}),
        ...(experienceDraft.studbookId ? { studbookId: experienceDraft.studbookId } : {}),
        ...(experienceDraft.actionType ? { actionType: experienceDraft.actionType } : {}),
        status: 'confirmed',
        syncState: 'local_workbench',
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        ...(auth.user?.username ? { reviewer: auth.user.username } : {}),
      };
      upsertLocalExperienceRule(saved);
      const persisted = readLocalExperienceRules().some((item) => item.id === saved.id && item.status === 'confirmed');
      if (persisted) {
        setSavedExperienceId(saved.id);
        setExperienceSync('local');
        setExperienceEditing(false);
      }
    } finally {
      setExperienceSaving(false);
    }
  };

  const dismissExperience = () => {
    experienceConflictRef.current = '';
    setExperienceDraft(null);
    setExperienceEditing(false);
    setSavedExperienceId('');
    setExperienceSync('');
    setExperienceBackendVersion(undefined);
  };

  const openExperienceLibrary = () => {
    window.location.hash = '#/settings?tab=experiences';
    onNavigate('settings', { tab: 'experiences' });
  };

  const resolve = async (action: ResearchConflictResolutionAction) => {
    if (!current || !canReview || submitting) return;
    const currentEvidence = buildEvidence(current);
    let chosenStatement: string | null = null;
    let candidatePandaId: string | null = null;
    if (action === 'approve_candidate') {
      const recommended = recommendedStatement?.trim();
      chosenStatement =
        currentEvidence.find((item) => item.statement.trim() === recommended)?.statement ||
        currentEvidence[0]?.statement ||
        null;
      if (!chosenStatement) {
        setError('这条建议缺少可采用的原文陈述，请打开证据核对后再决定。');
        return;
      }
    }
    if (action === 'confirm_identity') {
      candidatePandaId = chosenCandidate?.id ?? null;
      if (!candidatePandaId) {
        setError('请先在候选档案中选择一只熊猫，再确认身份。');
        return;
      }
      chosenStatement = currentEvidence[0]?.statement ?? null;
    }
    const draft = current.review_brief?.draft_rationale?.trim() || '';
    const decidedRationale = rationale.trim() || '对照原文与底库记录后人工确认。';
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      await researchApi.resolveResearchConflict(current.id, {
        action,
        chosen_statement: chosenStatement,
        candidate_panda_id: candidatePandaId,
        rationale: decidedRationale,
        rationale_origin:
          !rationaleTouched && draft && rationale.trim() === draft ? 'ai_prefilled_confirmed' : 'human_edited',
      });
      setNotice(ACTION_NOTICES[action] ?? '审核决定已记录。');
      openExperienceDraft(current, action, decidedRationale);
      await load();
      if (pending.filter((card) => card.id !== current.id).length === 0) setActiveTab('handled');
    } catch (err) {
      setError((err as Error).message || '提交审核决定失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  const sendChat = async () => {
    const message = chatInput.trim();
    if (!message || !activePanelCard || chatBusy || rechecking || !canChat) return;
    const target = activePanelCard;
    const revision = chatRevision.current;
    const history = chatMessages.map((item) => ({ role: item.role, content: item.content }));
    setChatBusy(true);
    setError('');
    setChatInput('');
    setChatMessages((previous) => [...previous, { role: 'user', content: message }]);
    try {
      const rawResponse = await researchApi.copilotChat({
        message,
        history,
        context: {
          route: 'review',
          run_id: target.run_id,
          conflict_id: target.id,
          panda_id: target.panda_id,
          focus_type: 'conflict',
          focus_id: target.id,
        },
      });
      const response = sanitizePublicCopy(rawResponse);
      if (chatRevision.current !== revision) return;
      setChatMessages((previous) => [...previous, { role: 'assistant', content: response.answer, response }]);
      const sync = response.workbench_sync;
      if (sync?.conflict_id === target.id) {
        await load();
        if (chatRevision.current !== revision) return;
        const updatedRationale = sync.updated_fields.rationale;
        if (target.id === current?.id && !rationaleTouched && updatedRationale) {
          setRationale((previous) => previous === rationale ? updatedRationale : previous);
        }
        setNotice('AI 助手已同步当前审核卡片。');
      }
    } catch (err) {
      if (chatRevision.current !== revision) return;
      setChatMessages((previous) => [
        ...previous,
        { role: 'assistant', content: assistantError(err, 'AI 助手暂时无法回答，请稍后再试。') },
      ]);
    } finally {
      if (chatRevision.current === revision) setChatBusy(false);
    }
  };

  const appendAssistant = (content: string) => {
    setDrawerTab('assistant');
    setChatMessages((previous) => [...previous, { role: 'assistant', content }]);
  };

  const runRecheck = async (targetCard: ResearchReviewCard, focusQuery?: string) => {
    if (!canReview) {
      appendAssistant('当前账号为只读权限，无法发起联网补充检索。');
      return;
    }
    if (targetCard.status !== 'pending') {
      appendAssistant('该条目已处理完成，仅待审核记录支持联网补充检索。');
      return;
    }
    if (rechecking || chatBusy) {
      appendAssistant('正在核对当前卡片，请等待本次操作完成。');
      return;
    }
    const revision = chatRevision.current;
    setDrawerTab('assistant');
    setChatMessages((previous) => [...previous, {
      role: 'user', content: `对「${targetCard.panda_name || '当前档案'}」发起联网补充检索`,
    }]);
    setRechecking(true);
    try {
      const result = await researchApi.recheckResearchConflict(targetCard.id, {
        allow_web_search: true,
        ...(focusQuery ? { focus_query: focusQuery } : {}),
      });
      if (chatRevision.current !== revision) return;
      const refreshed = await load().then(() => true, () => false);
      if (chatRevision.current !== revision) return;
      const { recheck, pool_status } = result;
      const reason = RECHECK_STOP_LABELS[recheck.termination_reason ?? ''] ??
        RECHECK_STOP_LABELS[recheck.stop_reason ?? ''] ?? '本次核对已完成';
      appendAssistant([
        `新增网页 ${recheck.new_pages} 页，新增证据 ${recheck.new_evidences} 条。`,
        `检索词：${recheck.search_queries.map(publicCopy).join('、') || '未使用新检索词'}。`,
        `停止原因：${reason}。`,
        `补检池剩余 ${pool_status?.remaining_pages ?? '未知'} 页。`,
        refreshed ? '左侧审核卡与原文证据页签已同步更新。' : '补检已完成，暂时无法刷新审核卡，请重新打开审核页。',
      ].join('\n'));
    } catch (err) {
      if (chatRevision.current === revision) appendAssistant(assistantError(err, '联网补充检索暂时失败，请稍后重试。'));
    } finally {
      if (chatRevision.current === revision) setRechecking(false);
    }
  };

  const runSuggestedAction = async (action: CopilotSuggestedAction) => {
    if (!activePanelCard) {
      appendAssistant('当前没有可操作的审核记录，请先选择一条。');
      return;
    }
    const writes = action.kind === 'recheck_conflict' || action.kind === 'fill_rationale';
    if (writes && (action.read_only || !canReview)) {
      appendAssistant(action.kind === 'recheck_conflict'
        ? '当前账号为只读权限，无法发起联网补充检索。'
        : '当前账号为只读权限，无法填写审核备注。');
      return;
    }
    if (writes && activePanelCard.status !== 'pending') {
      appendAssistant('该条目已处理完成，仅待审核记录支持补充检索和填写审核备注。');
      return;
    }
    if (action.kind === 'fill_rationale') {
      const draft = action.draft_rationale?.trim() || activePanelCard.review_brief?.draft_rationale?.trim();
      if (activePanelCard.id === current?.id && draft) {
        setActiveTab('pending');
        setRationale(draft);
        setRationaleTouched(true);
        setNoteOpen(true);
        appendAssistant('已将 AI 拟写的理由填入左侧审核备注框。');
      } else {
        appendAssistant('本条暂时没有可填写的审核理由。');
      }
      return;
    }
    if (action.kind === 'open_panda') {
      const target = action.panda_id || activePanelCard.panda_id;
      if (target) onNavigate('archive', { pandaId: target });
      else appendAssistant('本条还没有关联的熊猫档案。');
      return;
    }
    if (action.kind === 'open_conflict') {
      if (action.conflict_id && pending.some((card) => card.id === action.conflict_id)) {
        selectCard(action.conflict_id);
        setActiveTab('pending');
      } else {
        appendAssistant('这条记录已不在待审核列表中。');
      }
      return;
    }
    if (action.kind === 'recheck_conflict') {
      await runRecheck(activePanelCard);
    }
  };

  const pendingCount = pending.length;
  const handledCount = handled.length;

  return (
    <AdminShell active="review">
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <>
          <div className={panelMode === 'docked' && activePanelCard ? 'min-w-0 pb-16 lg:pr-[464px] lg:pb-0' : 'min-w-0 pb-16 lg:pb-0'}>
          <AdminPageHeader
            eyebrow="第 2 步 · 审核信息"
            title="一次只看一条"
            description="对照原文证据，采纳后自动进入待发布队列。"
            actions={
              <div className="bg-white flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-full border border-slate-200 px-3 py-1.5 text-[12px] shadow-xs sm:px-4 sm:py-2 sm:text-[12.5px]">
                <Inbox className="text-primary size-4" />
                还有 <strong className="text-primary">{pendingCount}</strong> 条等你确认
              </div>
            }
          />

          {viewerOnly && (
            <div className="mb-5">
              <ReadonlyNotice />
            </div>
          )}
          {error && (
            <div className="bg-[var(--pw-danger)] text-destructive mb-4 flex items-start gap-2 rounded-xl px-4 py-3 text-[13px]">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="bg-secondary text-secondary-foreground mb-4 flex items-start gap-2 rounded-xl px-4 py-3 text-[13px]">
              <Check className="mt-0.5 size-4 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {canReview && experienceDraft && (
            <Card className="mb-5 border-slate-200 bg-white shadow-[0_10px_28px_-24px_rgba(15,23,42,0.10)]">
              <CardContent className="pt-1">
                <div className="flex items-start gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-[#F1F5F9] text-[#1E3A5F]">
                    <Brain className="size-5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[15px] font-bold">AI 经验学习</h2>
                      {savedExperienceId ? (
                        <Badge variant="secondary" className="text-[11.5px] font-semibold">
                          {experienceSync === 'backend' ? '已入后端策略库' : '已记住'}
                        </Badge>
                      ) : (
                        <Badge variant="amber" className="text-[11.5px] font-semibold">待确认</Badge>
                      )}
                    </div>
                  </div>
                </div>

                {savedExperienceId ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted px-4 py-3">
                    <span className="text-slate-600 flex min-w-0 items-start gap-2 text-[12.5px] leading-relaxed">
                      <BookmarkCheck className="mt-0.5 size-4 shrink-0 text-[#1E3A5F]" aria-hidden="true" />
                      <span className="min-w-0 break-words">
                        {experienceSync === 'backend'
                          ? `已存入「${experienceTitle}」，后续任务按需召回。`
                          : `已暂存「${experienceTitle}」到本地经验库。`}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-semibold text-[#1E3A5F] hover:underline"
                      onClick={openExperienceLibrary}
                    >
                      查看经验库 <ArrowRight className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="mt-3 rounded-xl bg-muted/70 px-4 py-3.5">
                      {experienceEditing ? (
                        <div className="space-y-2.5">
                          <label className="block text-[12px] font-medium">
                            经验标题
                            <Input
                              value={experienceTitle}
                              onChange={(event) => setExperienceTitle(event.target.value)}
                              aria-label="经验标题"
                              className="mt-1 bg-white"
                            />
                          </label>
                          <label className="block text-[12px] font-medium">
                            经验内容
                            <textarea
                              value={experienceRule}
                              onChange={(event) => setExperienceRule(event.target.value)}
                              aria-label="经验内容"
                              rows={4}
                              maxLength={600}
                              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-[13px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                            />
                          </label>
                          <label className="block text-[12px] font-medium">
                            应用范围
                            <select
                              value={experienceScope}
                              onChange={(event) => setExperienceScope(event.target.value as ExperienceScope)}
                              aria-label="应用范围"
                              className="mt-1 h-9 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                            >
                              {EXPERIENCE_SCOPES.map((scope) => (
                                <option key={scope} value={scope}>{scope}</option>
                              ))}
                            </select>
                          </label>
                        </div>
                      ) : (
                        <>
                          <p className="text-[14px] font-semibold leading-snug break-words">{experienceTitle}</p>
                          <p className="text-slate-600 mt-1.5 text-[12.5px] leading-relaxed break-words">
                            {experienceRule}
                          </p>
                        </>
                      )}
                      <div className="mt-3 space-y-1 border-t border-slate-200 pt-3 text-[12px] leading-relaxed text-slate-500">
                        <p>应用范围：<span className="text-foreground font-medium">{experienceScope}</span></p>
                        <p>经验来源：<span className="text-foreground">{experienceDraft.sourceLabel}</span></p>
                      </div>
                    </div>
                    {experienceEditing ? (
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        <Button
                          className="w-full font-semibold"
                          disabled={experienceSaving}
                          onClick={() => void persistExperience(experienceTitle, experienceRule, experienceScope)}
                        >
                          {experienceSaving ? <Loader2 className="animate-spin" /> : <BookmarkCheck />} 保存并记住
                        </Button>
                        <Button
                          variant="outline"
                          className="w-full"
                          onClick={() => {
                            setExperienceTitle(experienceDraft.title);
                            setExperienceRule(experienceDraft.rule);
                            setExperienceScope(experienceDraft.scope);
                            setExperienceEditing(false);
                          }}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <div className="mt-3 grid gap-2 sm:grid-cols-3">
                        <Button
                          className="w-full font-semibold"
                          disabled={experienceSaving}
                          onClick={() => void persistExperience(experienceTitle, experienceRule, experienceScope)}
                        >
                          {experienceSaving ? <Loader2 className="animate-spin" /> : <BookmarkCheck />} 确认并记住
                        </Button>
                        <Button variant="outline" className="w-full" onClick={() => setExperienceEditing(true)}>
                          <Pencil /> 修改经验
                        </Button>
                        <Button variant="ghost" className="w-full" onClick={dismissExperience}>
                          不必记忆
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          )}

          <Tabs
            value={activeTab}
            onValueChange={(value) =>
              setActiveTab(value as 'pending' | 'handled' | 'contributions' | 'interactions')
            }
            className="mb-5 min-w-0"
          >
            <TabsList className="grid h-auto w-full grid-cols-2 gap-1 rounded-2xl p-1 sm:inline-flex sm:h-10 sm:w-fit sm:rounded-full sm:gap-0 sm:p-1 [&_[data-slot=tabs-trigger]]:min-w-0 [&_[data-slot=tabs-trigger]]:px-2 [&_[data-slot=tabs-trigger]]:text-[12.5px] sm:[&_[data-slot=tabs-trigger]]:px-4 sm:[&_[data-slot=tabs-trigger]]:text-sm">
              <TabsTrigger value="pending">待我确认（{pendingCount}）</TabsTrigger>
              <TabsTrigger value="handled">已经处理（{handledCount}）</TabsTrigger>
              <TabsTrigger value="contributions">公众共建投稿</TabsTrigger>
              <TabsTrigger value="interactions">评论与影像投稿</TabsTrigger>
            </TabsList>
            <TabsContent value="pending">
              {loading ? (
                <Card className="border-slate-200 shadow-sm">
                  <CardContent className="space-y-3 pt-1">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-20 w-full" />
                    <Skeleton className="h-24 w-full" />
                  </CardContent>
                </Card>
              ) : !current ? (
                <Card className="border-slate-200 shadow-sm">
                  <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
                    <span className="bg-secondary text-primary flex size-14 items-center justify-center rounded-3xl">
                      <Check className="size-7" />
                    </span>
                    <h2 className="text-[18px] font-semibold">今天的审核已经清空</h2>
                    <p className="text-slate-500 max-w-md text-[13px] leading-relaxed">
                      没有等待确认的信息。可以去采集新消息，或到发布页查看已经确认的更新。
                    </p>
                    <div className="mt-1 flex gap-2">
                      <Button variant="outline" asChild>
                        <a href="#/admin/collect">去采集消息</a>
                      </Button>
                      <Button asChild>
                        <a href="#/admin/publish">查看待发布更新</a>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-4">
                  <Card className="border-slate-200 shadow-[0_12px_32px_-26px_rgba(15,23,42,0.10)]">
                    <CardContent className="pt-1">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <PandaAvatar key={`${current.id}:${current.panda_photo_url}`} name={current.panda_name} photoUrl={current.panda_photo_url} />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h2 className="truncate text-[16px] font-semibold">
                                {current.panda_name || '未命名个体'}
                              </h2>
                              {current.studbook_id && (
                                <Badge variant="outline" className="font-mono text-[11px]">
                                  谱系号 {current.studbook_id}
                                </Badge>
                              )}
                              <Badge variant={life.tone === 'amber' ? 'amber' : 'muted'} className="text-[11px]">
                                {life.label}
                              </Badge>
                            </div>
                            <p className="text-muted-foreground mt-0.5 text-[12px]">
                              核对字段：{fieldLabel} ·{' '}
                              {CONFLICT_LABELS[current.conflict_type] ?? '需要人工核对'}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 text-[12px] text-muted-foreground">
                          <button
                            type="button"
                            aria-label="上一条"
                            className="hover:bg-accent rounded-full p-1.5 disabled:opacity-40"
                            disabled={pending.findIndex((card) => card.id === current.id) <= 0}
                            onClick={() => {
                              const index = pending.findIndex((card) => card.id === current.id);
                              if (index > 0) setSelectedId(pending[index - 1].id);
                            }}
                          >
                            <ChevronLeft className="size-4" />
                          </button>
                          <span className="tabular-nums">
                            {pending.findIndex((card) => card.id === current.id) + 1} / {pendingCount}
                          </span>
                          <button
                            type="button"
                            aria-label="下一条"
                            className="hover:bg-accent rounded-full p-1.5 disabled:opacity-40"
                            disabled={pending.findIndex((card) => card.id === current.id) >= pending.length - 1}
                            onClick={() => {
                              const index = pending.findIndex((card) => card.id === current.id);
                              if (index >= 0 && index < pending.length - 1) setSelectedId(pending[index + 1].id);
                            }}
                          >
                            <ChevronRight className="size-4" />
                          </button>
                        </div>
                      </div>

                      <h3 className="mt-6 text-[22px] font-bold leading-snug tracking-tight sm:text-[26px]">
                        {question}
                      </h3>

                      {identityMode && candidates.length > 0 && (
                        <div className="mt-4 rounded-xl border border-border p-3.5">
                          <p className="text-muted-foreground mb-2 text-[12px] font-medium">请选择对应的档案</p>
                          <div className="grid gap-2 sm:grid-cols-2">
                            {candidates.map((candidate) => {
                              const selected = selectedCandidateId === candidate.id;
                              return (
                                <button
                                  key={candidate.id}
                                  type="button"
                                  onClick={() => setSelectedCandidateId(candidate.id)}
                                  className={
                                    'rounded-xl border px-3.5 py-2.5 text-left text-[12.5px] transition-colors ' +
                                    (selected
                                      ? 'border-primary bg-secondary'
                                      : 'border-border hover:bg-accent')
                                  }
                                  aria-pressed={selected}
                                >
                                  <span className="flex items-center justify-between gap-2">
                                    <span className="font-medium">{candidate.name || '未命名个体'}</span>
                                    {selected && <Check className="text-primary size-4" />}
                                  </span>
                                  <span className="text-muted-foreground mt-0.5 block">
                                    谱系号 {candidate.studbook_id || '未知'}
                                    {candidate.birth_date ? ` · 出生 ${candidate.birth_date}` : ''}
                                    {candidate.current_location ? ` · ${candidate.current_location}` : ''}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div className="mt-5 grid gap-3 md:grid-cols-2">
                        <div className="bg-muted/70 rounded-xl border border-slate-200 p-4">
                          <p className="text-slate-500 flex items-center gap-1.5 text-[12px] font-semibold">
                            <BookOpen className="size-3.5" /> 百科当前记录
                          </p>
                          <p className="mt-2 max-h-44 overflow-y-auto text-[14px] leading-relaxed break-words">
                            {identityMode ? current.baseline_summary : baselineText}
                          </p>
                        </div>
                        <div className="rounded-xl border-2 border-[#1E3A5F]/65 bg-[#F8FAFC] p-4">
                          <p className="text-[#1E3A5F] flex items-center gap-1.5 text-[12.5px] font-bold">
                            <Sparkles className="size-3.5" /> AI 建议修改为
                          </p>
                          <p className="text-foreground mt-2 max-h-44 overflow-y-auto text-[14px] font-medium leading-relaxed break-words">
                            {identityMode && chosenCandidate
                              ? `${chosenCandidate.name || '未命名个体'}（谱系号 ${
                                  chosenCandidate.studbook_id || '未知'
                                }）`
                              : proposedText}
                          </p>
                        </div>
                      </div>

                      <div className="bg-[var(--pw-amber-soft)] mt-4 flex items-start gap-2 rounded-xl px-4 py-3 text-[12.5px] leading-relaxed">
                        <Sparkles className="mt-0.5 size-4 shrink-0 text-[var(--pw-amber)]" />
                        <div>
                          <p className="font-medium text-[var(--pw-amber)]">AI 判断理由</p>
                          <p className="mt-0.5">{aiReason || '本批次未保存判断理由，请以原文证据为准。'}</p>
                        </div>
                      </div>

                      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px]">
                        {topSource ? (
                          <>
                            <span className="text-muted-foreground">关键来源</span>
                            <Badge variant={topSource.trustTier === 'A_official' ? 'default' : 'outline'}>
                              {sourceTierLabel(topSource)}
                            </Badge>
                            <span className="font-medium">{topSource.sourceName || '未知来源'}</span>
                            <span className="text-muted-foreground">{topSource.publishedOn || '日期未记录'}</span>
                          </>
                        ) : (
                          <span className="text-muted-foreground">这条记录暂未保存可展示的原文来源。</span>
                        )}
                        <button
                          type="button"
                          className="text-primary inline-flex items-center gap-1 font-medium hover:underline"
                          onClick={() => openDrawer(current)}
                        >
                          查看原文证据 <ExternalLink className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={!canChat}
                          className="text-primary inline-flex items-center gap-1 font-medium hover:underline"
                          onClick={() => openDrawer(current, 'assistant')}
                        >
                          <Bot className="size-3.5" /> 问问 AI 助手
                        </button>
                      </div>

                      <div className="mt-5 grid gap-2.5 sm:grid-cols-3">
                        <Button
                          size="xl"
                          className="w-full"
                          disabled={!canReview || submitting || (identityMode && !chosenCandidate)}
                          onClick={() => resolve(identityMode ? 'confirm_identity' : 'approve_candidate')}
                        >
                          {submitting ? <Loader2 className="animate-spin" /> : <Check />}
                          {identityMode ? '确认是这只' : '采纳建议'}
                        </Button>
                        <Button
                          size="xl"
                          variant="outline"
                          className="w-full"
                          disabled={!canReview || submitting}
                          onClick={() => resolve('keep_baseline')}
                        >
                          <X /> {identityMode ? '都不是，保留原记录' : '保留原记录'}
                        </Button>
                        <Button
                          size="xl"
                          variant="ghost"
                          className="w-full text-[var(--pw-amber)] hover:bg-[var(--pw-amber-soft)]"
                          disabled={!canReview || submitting}
                          onClick={() => resolve('mark_uncertain')}
                        >
                          <AlertCircle /> 暂时无法确认
                        </Button>
                      </div>

                      <div className="mt-3">
                        <button
                          type="button"
                          className="text-muted-foreground hover:text-foreground text-[12px] underline-offset-2 hover:underline"
                          onClick={() => setNoteOpen((previous) => !previous)}
                        >
                          {noteOpen ? '收起审核备注' : '补充审核备注（可选）'}
                        </button>
                        {noteOpen && (
                          <textarea
                            value={rationale}
                            onChange={(event) => {
                              setRationale(event.target.value);
                              setRationaleTouched(true);
                            }}
                            rows={3}
                            maxLength={2000}
                            disabled={!canReview}
                            aria-label="审核备注"
                            className="border-input bg-card focus-visible:border-ring focus-visible:ring-ring/30 mt-2 w-full rounded-xl border px-3 py-2 text-[13px] outline-none focus-visible:ring-2"
                          />
                        )}
                      </div>
                    </CardContent>
                  </Card>

                  <div className="mt-4">
                    <div className="bg-white flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-slate-300 px-4 py-3 text-[12.5px] shadow-xs">
                      <span className="text-slate-500">做出决定后的效果</span>
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="bg-muted rounded-lg px-2.5 py-1 line-through decoration-[#94A3B8]/60">
                          {shortText(identityMode ? current.baseline_summary : baselineText)}
                        </span>
                        <ArrowRight className="text-slate-500 size-3.5 shrink-0" />
                        <span className="bg-secondary text-secondary-foreground rounded-lg px-2.5 py-1 font-medium">
                          {shortText(
                            identityMode && chosenCandidate
                              ? chosenCandidate.name || '未命名个体'
                              : proposedText,
                          )}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </TabsContent>

            <TabsContent value="handled">
              {handled.length === 0 ? (
                <Card className="border-slate-200 shadow-sm">
                  <CardContent className="text-slate-500 py-12 text-center text-[13px]">
                    还没有处理过的记录。完成第一条审核后，可以在这里回看。
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-3">
                  {handled.map((card) => (
                    <Card key={card.id} className="border-slate-200 shadow-sm">
                      <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">
                            {card.panda_name}
                            <Badge variant="secondary" className="text-[11.5px]">
                              {card.resolution_action === 'approve_candidate'
                                ? '已采纳'
                                : card.resolution_action === 'keep_baseline'
                                  ? '保留原记录'
                                  : card.resolution_action === 'confirm_identity'
                                    ? '已确认身份'
                                    : '暂时无法确认'}
                            </Badge>
                            <span className="text-muted-foreground text-[11.5px] font-normal">
                              {formatDate(card.resolved_at)}
                            </span>
                          </p>
                          <p className="text-muted-foreground mt-1 line-clamp-2 text-[12.5px]">
                            {card.chosen_statement || card.baseline_summary} · {card.rationale || '未填写备注'}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {canReview && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openExperienceDraft(card, card.resolution_action, card.rationale)}
                            >
                              <Sparkles className="size-4" /> 提炼为可复用经验
                            </Button>
                          )}
                          <Button variant="outline" size="sm" onClick={() => openDrawer(card)}>
                            <FileText className="size-4" /> 查看证据
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              )}
            </TabsContent>
            <TabsContent value="contributions">
              <PublicContributionReviewPanel />
            </TabsContent>
            <TabsContent value="interactions">
              <PublicInteractionReviewPanel />
            </TabsContent>
          </Tabs>
          </div>

          {activePanelCard && (
            <ReviewAssistantPanel
              mode={panelMode}
              onModeChange={changePanelMode}
              onRestore={() => changePanelMode(lastOpenMode.current)}
              name={`${activePanelCard.panda_name || '当前记录'} · 来源已按官方优先排序`}
            >
              <Tabs value={drawerTab} onValueChange={setDrawerTab} className="min-h-0 flex-1 gap-0">
                <div className="border-slate-200 border-b px-3 py-2">
                  <TabsList className="w-full">
                    <TabsTrigger value="evidence">权威原文证据</TabsTrigger>
                    <TabsTrigger value="assistant" disabled={!canChat}>
                      AI 助手
                    </TabsTrigger>
                  </TabsList>
                </div>
                <TabsContent value="evidence" className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
                  {evidences.length === 0 ? (
                    <p className="text-slate-500 rounded-xl border border-slate-200 px-4 py-6 text-center text-[13px]">
                      这条记录暂未保存可展示的原文证据。
                    </p>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-2">
                        {evidences.map((item, index) => (
                          <button
                            key={`${item.id}-${index}`}
                            type="button"
                            onClick={() => setEvidenceIndex(index)}
                            className={
                              'max-w-full rounded-full border px-3 py-1.5 text-[12px] transition-colors ' +
                              (index === evidenceIndex
                                ? 'border-primary bg-secondary text-secondary-foreground'
                                : 'border-border text-muted-foreground hover:bg-accent')
                            }
                          >
                            {index + 1}. {sourceTierLabel(item)} · {item.sourceName || '未知来源'}
                          </button>
                        ))}
                      </div>
                      {selectedEvidence && (
                        <div className="space-y-3">
                          <div className="bg-card rounded-xl border border-border p-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="text-[13.5px] font-semibold">
                                  {selectedEvidence.sourceName || '未知来源'}
                                </p>
                                <p className="text-muted-foreground mt-0.5 text-[11.5px]">
                                  {sourceTierLabel(selectedEvidence)} · 发布{' '}
                                  {selectedEvidence.publishedOn || '日期未记录'}
                                </p>
                              </div>
                              {safeUrl(selectedEvidence.sourceUrl) && (
                                <a
                                  href={safeUrl(selectedEvidence.sourceUrl) ?? '#'}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-primary inline-flex items-center gap-1 text-[12px] font-medium hover:underline"
                                >
                                  打开原文 <ExternalLink className="size-3.5" />
                                </a>
                              )}
                            </div>
                            <blockquote className="mt-3 rounded-lg bg-[var(--pw-amber-soft)] px-3 py-2.5 text-[13.5px] leading-relaxed break-words">
                              <mark className="bg-[var(--pw-highlight)] px-0.5">
                                {selectedEvidence.quote || '该来源未保存逐字原文，请以原文链接为准。'}
                              </mark>
                            </blockquote>
                            {selectedEvidence.statement && (
                              <p className="text-muted-foreground mt-2 text-[12px] leading-relaxed">
                                结构化陈述：{publicCopy(selectedEvidence.statement)}
                              </p>
                            )}
                          </div>
                          {activePanelCard.panda_id && (
                            <button
                              type="button"
                              className="text-primary inline-flex items-center gap-1 text-[12.5px] font-medium hover:underline"
                              onClick={() => onNavigate('archive', { pandaId: activePanelCard.panda_id ?? undefined })}
                            >
                              <BookOpen className="size-4" /> 打开这只熊猫的档案
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </TabsContent>
                <TabsContent value="assistant" className="flex min-h-0 flex-1 flex-col">
                  {!canReview && (
                    <p className="text-slate-500 bg-muted mx-4 mt-3 rounded-xl px-3 py-2 text-[12px]">
                      当前账号为只读访问，可以询问 AI，但不会改写审核卡片或提交决定。
                    </p>
                  )}
                  <div ref={chatList} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
                    {chatMessages.length === 0 && (
                      <div className="text-slate-500 space-y-2 rounded-xl border border-dashed border-slate-200 p-4 text-[12.5px] leading-relaxed">
                        <p className="text-foreground flex items-center gap-1.5 font-medium">
                          <MessageSquareText className="size-4" /> 可以这样问
                        </p>
                        <p>“这条说法和底库差在哪里？”</p>
                        <p>“哪个来源最值得信？”</p>
                        <p>“帮我写一句采纳理由。”</p>
                      </div>
                    )}
                    {chatMessages.map((message, index) => (
                      <div
                        key={index}
                        className={
                          'rounded-xl px-3.5 py-2.5 text-[12.5px] leading-relaxed ' +
                          (message.role === 'user'
                            ? 'bg-secondary text-secondary-foreground ml-8'
                            : 'bg-muted mr-4')
                        }
                      >
                        <p className="whitespace-pre-wrap break-words">{message.content}</p>
                        {message.response?.citations?.length ? (
                          <div className="mt-2 space-y-1 border-t border-border pt-2">
                            {message.response.citations.map((citation, citationIndex) => (
                              <p key={citation.id} className="text-[11.5px] pw-break-anywhere">
                                [{citationIndex + 1}] {citation.label}
                                {safeUrl(citation.url) && (
                                  <a
                                    href={safeUrl(citation.url) ?? '#'}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-primary ml-1 hover:underline"
                                  >
                                    原文
                                  </a>
                                )}
                              </p>
                            ))}
                          </div>
                        ) : null}
                        {message.response?.suggested_actions?.length ? (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {message.response.suggested_actions.map((action, actionIndex) => (
                              <button
                                key={`${action.kind}-${actionIndex}`}
                                type="button"
                                className="border-border hover:bg-accent rounded-full border px-2.5 py-1 text-[11.5px] disabled:cursor-not-allowed disabled:opacity-50"
                                disabled={chatBusy || rechecking}
                                onClick={() => void runSuggestedAction(action)}
                              >
                                {action.label}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {chatBusy && (
                      <p role="status" className="text-muted-foreground flex items-center gap-1.5 text-[12px]">
                        <Loader2 className="size-3.5 animate-spin" /> AI 正在核对当前卡片…
                      </p>
                    )}
                    {rechecking && (
                      <p role="status" className="text-muted-foreground flex items-center gap-1.5 rounded-xl bg-muted px-3 py-2 text-[12px]">
                        <Loader2 className="size-3.5 animate-spin" /> 正在联网补充检索并交叉核对原文，通常需要 10–30 秒…
                      </p>
                    )}
                  </div>
                  <div className="border-border space-y-2 border-t px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!canReview || activePanelCard.status !== 'pending' || rechecking || chatBusy}
                        title={
                          !canReview
                            ? '当前账号为只读权限，无法发起联网补充检索。'
                            : activePanelCard.status !== 'pending'
                              ? '该条目已处理完成，仅待审核记录支持联网补充检索。'
                              : undefined
                        }
                        onClick={() => void runRecheck(activePanelCard)}
                      >
                        {rechecking ? <Loader2 className="animate-spin" /> : <Sparkles />} 联网补充检索
                      </Button>
                      {!canReview && (
                        <span className="text-muted-foreground text-[11.5px]">只读账号不能发起补检，可继续询问 AI。</span>
                      )}
                      {canReview && activePanelCard.status !== 'pending' && (
                        <span className="text-muted-foreground text-[11.5px]">该条目已处理完成，仅待审核记录支持补检。</span>
                      )}
                    </div>
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void sendChat();
                      }}
                    >
                      <Input
                        value={chatInput}
                        onChange={(event) => setChatInput(event.target.value)}
                        placeholder="问 AI：这条证据说明了什么？"
                        aria-label="向 AI 助手提问"
                        disabled={chatBusy || rechecking || !canChat}
                      />
                      <Button
                        type="submit"
                        size="icon"
                        aria-label="发送给 AI 助手"
                        disabled={chatBusy || rechecking || !chatInput.trim() || !canChat}
                      >
                        <SendHorizontal className="size-4" />
                      </Button>
                    </form>
                    <p className="text-muted-foreground text-[11px]">
                      回答只读取当前工作区的冲突、证据与轨迹，不会自动提交审核决定。
                    </p>
                  </div>
                </TabsContent>
              </Tabs>
            </ReviewAssistantPanel>
          )}
        </>
      )}
    </AdminShell>
  );
}
