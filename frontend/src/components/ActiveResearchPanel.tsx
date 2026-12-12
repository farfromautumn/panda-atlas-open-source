import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PandaLibraryDrawer } from './PandaLibraryDrawer';
import { SemanticTimeBadges, StructuredFieldsTags } from './ResearchMetadataBadges';
import { EvidenceTierBadge } from './StatusPill';
import { researchApi } from '../services/researchApi';
import {
  canTriggerPaidVerification,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  CreateResearchRunPayload,
  LibraryPanda,
  NavigateOptions,
  ResearchFactRecord,
  ResearchMode,
  ResearchRedlineFlag,
  ResearchRunDetail,
  ResearchRunSummary,
  ResearchStage,
  SearchProviderId,
  WatchedSite,
  WorkbenchRoute,
} from '../types/verification';

interface ActiveResearchPanelProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

function isOfficiallyCorroborated(fact: ResearchFactRecord): boolean {
  if (fact.corroborated_by_url) return true;
  if (!fact.corroboration_status) return false;
  const normalized = fact.corroboration_status.trim().toLowerCase();
  return (
    normalized.length > 0 &&
    normalized !== 'none' &&
    normalized !== 'uncorroborated' &&
    normalized !== 'failed' &&
    normalized !== 'pending'
  );
}

const CorroborationBadge: React.FC<{ fact: ResearchFactRecord }> = ({ fact }) => {
  if (!isOfficiallyCorroborated(fact)) return null;
  if (fact.corroborated_by_url) {
    return (
      <a
        href={fact.corroborated_by_url}
        target="_blank"
        rel="noreferrer"
        title={`官方补证来源：${fact.corroborated_by_url}`}
        className="px-1.5 py-0.5 rounded-[3px] border border-[var(--status-update)] text-[11px] font-medium text-[var(--status-update)] hover:opacity-80"
      >
        已官方补证 ↗
      </a>
    );
  }
  return (
    <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--status-update)] text-[11px] font-medium text-[var(--status-update)]">
      已官方补证
    </span>
  );
};

type ResultViewTab = 'pages' | 'published' | 'issues';

const MODE_OPTIONS: Array<{ key: ResearchMode; label: string; desc: string }> = [
  {
    key: 'site_crawl',
    label: '白名单批量采集（推荐）',
    desc: '默认全选所有已启用的可信来源批量抓取，自动发现熊猫个体与最新动态。',
  },
  {
    key: 'keyword_search',
    label: '全网主动探索',
    desc: '不指定熊猫，按通用领域关键词全网发现最新新闻与公告网页。',
  },
  {
    key: 'hybrid',
    label: '指定熊猫核验',
    desc: '关联资料库熊猫或手动输入目标熊猫名称、谱系号与核验关键词，执行定向核验。',
  },
];

const MODE_LABELS: Record<ResearchMode, string> = {
  site_crawl: '白名单批量采集',
  keyword_search: '全网主动探索',
  hybrid: '指定熊猫核验',
};

const MAX_PAGE_PRESETS = [20, 100, 500, 1000] as const;

const STAGES: Array<{ key: ResearchStage; label: string }> = [
  { key: 'discovering', label: '发现候选网页' },
  { key: 'fetching', label: '抓取页面原文' },
  { key: 'extracting', label: 'AI 筛证提取事实' },
  { key: 'triaging', label: '比对资料库分流' },
  { key: 'completed', label: '完成' },
];

const DISCOVERY_LABELS: Record<string, string> = {
  search_hit: '全网搜索',
  watched_site: '关注网站',
  direct_url: '直采链接',
};

const CATEGORY_LABELS: Record<string, string> = {
  location: '现居场馆/地点',
  gender: '性别',
  birth: '出生信息',
  identity: '身份/谱系',
  kinship: '亲缘关系',
  event: '动态事件',
  other: '其他属性',
};

const TRIAGE_REASON_LABELS: Record<string, string> = {
  no_conflict_verified: '原文核实无冲突',
  conflict_with_baseline: '与资料库现存记录冲突',
  competing_candidates: '多条来源陈述互相冲突',
  redline_mandatory_review: '命中人工复核红线规则',
  quote_ungrounded: '逐字原话未能在抓取正文中核实',
  missing_published_date: '网页缺少明确发布日期',
  unverified_external_domain: '非高可信关注域名来源，降为待核实',
  new_panda_candidate: '未匹配到现库熊猫，已归为新个体建档线索',
  already_matches_baseline: '与现有资料库完全一致',
  already_in_timeline: '该事件已存在于资料库时间线',
  alias_matches_baseline: '名称或别名已匹配资料库现有记录',
  alias_discovered: '发现新别名并写入版本历史',
  agent_identity_ambiguous: 'AI 研判身份存在歧义，转人工确认',
  agent_missing_baseline: 'AI 未找到对应底库档案，转人工核对',
  agent_needs_verification: 'AI 建议进一步核实',
  agent_skip_noise: 'AI 判定为噪声信息，已过滤',
  ambiguous_identity: '同名或同谱系号个体存在歧义',
  claim_ungrounded: '陈述未能与原文逐字对齐',
  extraction_incomplete: '信息抽取不完整，待人工补充',
  needs_verification: '待进一步核实',
};

function isPredominantlyChinese(text: string | null | undefined): boolean {
  if (!text) return false;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk > 0 && cjk >= latin;
}

const REDLINE_LABELS: Record<ResearchRedlineFlag, string> = {
  studbook_name_conflict: '谱系号与名字冲突',
  gender_correction: '性别更正',
  sensitive_identity_pii: '敏感身份信息',
  sensitive_precise_location: '精确位置敏感',
};

const SEARCH_PROVIDER_NAMES: Record<SearchProviderId, string> = {
  builtin_public: '内置公开网页搜索',
  deepseek_search: 'DeepSeek 搜索',
  bocha: '博查 Bocha',
  tavily: 'Tavily',
  serper: 'Serper',
  custom_http: '自定义 HTTP API',
};

function formatDateTime(raw: string | null | undefined): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

export const ActiveResearchPanel: React.FC<ActiveResearchPanelProps> = ({ onNavigate }) => {
  const session = useSessionStore();
  const canLaunch = canTriggerPaidVerification(session.auth.user);
  const viewerOnly = isViewerRole(session.auth.user);

  const [mode, setMode] = useState<ResearchMode>('site_crawl');
  const [query, setQuery] = useState('');
  const [selectedPandaId, setSelectedPandaId] = useState('');
  const [pandaName, setPandaName] = useState('');
  const [studbookId, setStudbookId] = useState('');
  const [selectedSiteIds, setSelectedSiteIds] = useState<string[]>([]);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [directUrlsText, setDirectUrlsText] = useState('');
  const [maxPages, setMaxPages] = useState<number>(100);
  const [maxPagesInput, setMaxPagesInput] = useState<string>('100');

  const [pandas, setPandas] = useState<LibraryPanda[]>([]);
  const [watchedSites, setWatchedSites] = useState<WatchedSite[]>([]);
  const [historyRuns, setHistoryRuns] = useState<ResearchRunSummary[]>([]);
  const [activeRun, setActiveRun] = useState<ResearchRunDetail | null>(null);
  const [resultTab, setResultTab] = useState<ResultViewTab>('issues');
  const [triageFilter, setTriageFilter] = useState<
    'all' | 'conflict_review' | 'needs_verification' | 'new_panda_candidate'
  >('all');
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);

  const [loadingInit, setLoadingInit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retriaging, setRetriaging] = useState(false);
  const [retriageMsg, setRetriageMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [aiBlockerMsg, setAiBlockerMsg] = useState<string | null>(null);
  const [libraryDrawerOpen, setLibraryDrawerOpen] = useState(false);

  // Add-Panda modal state
  const [pandaModalOpen, setPandaModalOpen] = useState(false);
  const [newPandaName, setNewPandaName] = useState('');
  const [newPandaStudbook, setNewPandaStudbook] = useState('');
  const [newPandaAliases, setNewPandaAliases] = useState('');
  const [newPandaGender, setNewPandaGender] = useState('');
  const [newPandaLocation, setNewPandaLocation] = useState('');
  const [newPandaBirth, setNewPandaBirth] = useState('');
  const [newPandaSummary, setNewPandaSummary] = useState('');
  const [savingPanda, setSavingPanda] = useState(false);
  const [pandaFormError, setPandaFormError] = useState<string | null>(null);

  const loadRunDetail = useCallback(async (runId: string) => {
    try {
      const detail = await researchApi.getResearchRunDetail(runId);
      setActiveRun(detail);
      setHistoryRuns((prev) =>
        prev.map((item) => (item.id === detail.id ? { ...item, ...detail } : item)),
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取采集详情失败。');
    }
  }, []);

  const handleRetriage = useCallback(async () => {
    if (!activeRun || retriaging) return;
    setRetriaging(true);
    setErrorMsg(null);
    setRetriageMsg(null);
    try {
      const result = await researchApi.retriageRun(activeRun.id);
      setActiveRun(result.run);
      setHistoryRuns((prev) =>
        prev.map((item) => (item.id === result.run.id ? { ...item, ...result.run } : item)),
      );
      setRetriageMsg(
        `复核重算完成：复用缓存 ${result.cached_pages} 页，重新抽取 ${result.reextracted_pages} 页，跳过 ${result.skipped_pages} 页；当前冲突 ${result.after_counts.conflicts} 项、待发布 ${result.after_counts.publish_queued} 项。`,
      );
    } catch (err) {
      const code = (err as { code?: string })?.code;
      setErrorMsg(
        code === 'research_run_in_progress'
          ? '该采集任务仍在执行中，完成后再执行复核重算。'
          : err instanceof Error
            ? err.message
            : '复核重算失败。',
      );
    } finally {
      setRetriaging(false);
    }
  }, [activeRun, retriaging]);

  const loadWorkspace = useCallback(async () => {
    if (!session.auth.user) return;
    setLoadingInit(true);
    setErrorMsg(null);
    try {
      const [loadedPandas, loadedSites, loadedRuns] = await Promise.all([
        researchApi.listLibraryPandas(),
        researchApi.listWatchedSites(),
        researchApi.listResearchRuns(20),
      ]);
      setPandas(loadedPandas);
      setWatchedSites(loadedSites);
      setSelectedSiteIds(loadedSites.filter((s) => s.crawl_enabled).map((s) => s.id));
      setHistoryRuns(loadedRuns);
      if (loadedRuns.length > 0) {
        const latestDetail = await researchApi.getResearchRunDetail(loadedRuns[0].id);
        setActiveRun(latestDetail);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载主动采集工作区数据失败。');
    } finally {
      setLoadingInit(false);
    }
  }, [session.auth.user]);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  // Poll running/queued run
  useEffect(() => {
    if (!activeRun || (activeRun.status !== 'queued' && activeRun.status !== 'running')) {
      return;
    }
    const timer = window.setTimeout(() => {
      void loadRunDetail(activeRun.id);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [activeRun, loadRunDetail]);

  const handleSelectLibraryPanda = (id: string) => {
    setSelectedPandaId(id);
    const chosen = pandas.find((p) => p.id === id);
    if (!chosen) return;
    setPandaName(chosen.name);
    setStudbookId(chosen.studbook_id ?? '');
    if (!query.trim()) {
      setQuery(`大熊猫 ${chosen.name} 最新动态与基本信息`);
    }
  };

  const handleToggleSite = (siteId: string) => {
    setSelectedSiteIds((prev) =>
      prev.includes(siteId) ? prev.filter((id) => id !== siteId) : [...prev, siteId],
    );
  };

  const handleCreatePanda = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canLaunch) return;
    if (!newPandaName.trim() || !newPandaSummary.trim()) {
      setPandaFormError('请填写熊猫名称与当前基础摘要。');
      return;
    }
    setSavingPanda(true);
    setPandaFormError(null);
    try {
      const created = await researchApi.createLibraryPanda({
        name: newPandaName.trim(),
        studbook_id: newPandaStudbook.trim() || null,
        aliases: newPandaAliases
          .split(/[，,]/)
          .map((s) => s.trim())
          .filter(Boolean),
        gender: newPandaGender.trim() || null,
        current_location: newPandaLocation.trim() || null,
        birth_date: newPandaBirth.trim() || null,
        summary: newPandaSummary.trim(),
      });
      setPandas((prev) => [created, ...prev]);
      setSelectedPandaId(created.id);
      setPandaName(created.name);
      setStudbookId(created.studbook_id ?? '');
      if (!query.trim()) {
        setQuery(`大熊猫 ${created.name} 最新动态`);
      }
      setPandaModalOpen(false);
      setNewPandaName('');
      setNewPandaStudbook('');
      setNewPandaAliases('');
      setNewPandaGender('');
      setNewPandaLocation('');
      setNewPandaBirth('');
      setNewPandaSummary('');
    } catch (err) {
      setPandaFormError(err instanceof Error ? err.message : '保存资料库熊猫失败。');
    } finally {
      setSavingPanda(false);
    }
  };

  const handleStartRun = async () => {
    if (!canLaunch || submitting) return;
    setErrorMsg(null);
    setAiBlockerMsg(null);

    const directUrls = directUrlsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const clampedMaxPages = Math.min(1000, Math.max(1, Math.round(maxPages || 100)));

    const payload: CreateResearchRunPayload =
      mode === 'site_crawl'
        ? {
            mode: 'site_crawl',
            panda_id: null,
            panda_name: null,
            studbook_id: null,
            site_ids: selectedSiteIds,
            direct_urls: directUrls,
            max_pages: clampedMaxPages,
          }
        : mode === 'keyword_search'
          ? {
              mode: 'keyword_search',
              query: query.trim() || undefined,
              panda_id: null,
              panda_name: null,
              studbook_id: null,
              site_ids: selectedSiteIds,
              direct_urls: directUrls,
              max_pages: clampedMaxPages,
            }
          : {
              mode: 'hybrid',
              query: query.trim() || undefined,
              panda_id: selectedPandaId || null,
              panda_name: pandaName.trim() || null,
              studbook_id: studbookId.trim() || null,
              site_ids: selectedSiteIds,
              direct_urls: directUrls,
              max_pages: clampedMaxPages,
            };

    setSubmitting(true);
    try {
      const created = await researchApi.createResearchRun(payload);
      setHistoryRuns((prev) => [created, ...prev.filter((r) => r.id !== created.id)]);
      const detail = await researchApi.getResearchRunDetail(created.id);
      setActiveRun(detail);
      setResultTab('pages');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发起主动采集任务失败。';
      const code = (err as { code?: string })?.code;
      if (code === 'ai_unconfigured' || code === 'ai_workload_not_approved') {
        setAiBlockerMsg(msg);
      } else {
        setErrorMsg(msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const publishedFacts = useMemo(
    () => (activeRun?.facts ?? []).filter((f) => f.triage_outcome === 'publish_queued'),
    [activeRun],
  );
  const conflictFacts = useMemo(
    () => (activeRun?.facts ?? []).filter((f) => f.triage_outcome === 'conflict_review'),
    [activeRun],
  );
  const needsVerificationFacts = useMemo(
    () => (activeRun?.facts ?? []).filter((f) => f.triage_outcome === 'needs_verification'),
    [activeRun],
  );
  const newPandaCandidateFacts = useMemo(
    () => (activeRun?.facts ?? []).filter((f) => f.triage_outcome === 'new_panda_candidate'),
    [activeRun],
  );
  const unchangedFacts = useMemo(
    () => (activeRun?.facts ?? []).filter((f) => f.triage_outcome === 'unchanged'),
    [activeRun],
  );
  const issueFacts = useMemo(
    () => [...conflictFacts, ...needsVerificationFacts, ...newPandaCandidateFacts],
    [conflictFacts, needsVerificationFacts, newPandaCandidateFacts],
  );
  const filteredIssueFacts = useMemo(() => {
    if (triageFilter === 'conflict_review') return conflictFacts;
    if (triageFilter === 'needs_verification') return needsVerificationFacts;
    if (triageFilter === 'new_panda_candidate') return newPandaCandidateFacts;
    return issueFacts;
  }, [triageFilter, conflictFacts, needsVerificationFacts, newPandaCandidateFacts, issueFacts]);

  const siteTrustByName = useMemo(() => {
    const map = new Map<string, WatchedSite['trust_tier']>();
    for (const site of watchedSites) {
      map.set(site.name, site.trust_tier);
    }
    return map;
  }, [watchedSites]);

  const aiNotReady =
    session.health?.reachable &&
    session.health.aiServiceStatus &&
    session.health.aiServiceStatus !== 'ready';

  const selectedPanda = useMemo(
    () => pandas.find((p) => p.id === selectedPandaId) ?? null,
    [pandas, selectedPandaId],
  );

  const handlePandaUpdated = useCallback((updated: LibraryPanda) => {
    setPandas((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  }, []);

  const currentStageIndex = useMemo(() => {
    if (!activeRun) return -1;
    if (activeRun.current_stage === 'failed') return -1;
    return STAGES.findIndex((s) => s.key === activeRun.current_stage);
  }, [activeRun]);

  if (!session.auth.user) {
    return (
      <section className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3 text-[13px]">
        <div className="space-y-1">
          <p className="font-medium text-[var(--ink-primary)]">请先登录工作台账号</p>
          <p className="text-[var(--ink-secondary)]">
            登录后可发起全网主动搜索、配置指定网站爬取、并查看历史采集正文与事实提取详情（评委或外部核验请使用只读账号）。
          </p>
        </div>
        <button
          type="button"
          onClick={() => sessionStore.openLoginModal()}
          className="px-4 py-2 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 shrink-0"
        >
          登录账号
        </button>
      </section>
    );
  }

  return (
    <div className="space-y-6 text-[13px]">
      {/* AI Configuration / Approval Blocker Banner */}
      {(aiBlockerMsg || aiNotReady) && (
        <div
          role="alert"
          className="p-3.5 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="text-[12.5px] text-[var(--status-conflict)] font-medium">
            {aiBlockerMsg ??
              (session.health?.aiServiceStatus === 'test_only'
                ? '当前 AI 模型处于「已保存密钥 · 仅连接测试态」，如发起真实 AI 采集需确认业务调用已获批准或核对设置。'
                : '当前 AI 服务尚未就绪或未配置密钥，发起主动采集前请先前往「系统设置 -> AI 模型与密钥」完成配置。')}
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings', { tab: 'ai' })}
            className="px-3 py-1.5 rounded-[4px] bg-[var(--ink-primary)] text-white text-[12.5px] font-medium hover:opacity-90 whitespace-nowrap"
          >
            前往系统设置配置 AI Key →
          </button>
        </div>
      )}

      {viewerOnly && (
        <div
          role="status"
          className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
        >
          只读账号仅支持查看历史采集记录、网页原文与提取事实；新建熊猫档案与「开始主动采集」已锁定。
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[13px] text-[var(--status-conflict)]"
        >
          {errorMsg}
        </div>
      )}

      {retriageMsg && (
        <div
          role="status"
          className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[13px] text-[var(--status-update)]"
        >
          {retriageMsg}
        </div>
      )}

      {/* Section 1: Active Search & Crawl Launch Form */}
      <section aria-label="发起主动采集" className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)]">
              1. 采集模式与核验目标配置
            </h2>
            <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
              真实抓取网页正文并要求模型逐字引用，严禁以搜索摘要代替原文证据
            </p>
          </div>
          <button
            type="button"
            disabled={pandas.length === 0}
            onClick={() => setLibraryDrawerOpen(true)}
            className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            我方 904 档案详情与版本{selectedPanda ? ` (v${selectedPanda.version})` : ''}
          </button>
        </div>

        {/* 3-Mode Selector */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3" role="radiogroup" aria-label="采集模式">
          {MODE_OPTIONS.map((opt) => {
            const active = mode === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setMode(opt.key)}
                className={`text-left p-3.5 rounded-[5px] border transition-colors ${
                  active
                    ? 'border-[var(--ink-primary)] bg-[var(--surface-subtle)]'
                    : 'border-[var(--border-hairline)] bg-white hover:bg-[var(--surface-hover)]'
                }`}
              >
                <div className="font-semibold text-[13.5px] text-[var(--ink-primary)]">
                  {opt.label}
                </div>
                <p className="mt-1 text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                  {opt.desc}
                </p>
              </button>
            );
          })}
        </div>

        {/* Mode-specific inputs */}
        {mode === 'keyword_search' && (
          <div className="space-y-1">
            <label htmlFor="research-query-input" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
              全网探索关键词（不指定熊猫）
            </label>
            <input
              id="research-query-input"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="如：大熊猫保护研究中心 最新动态 / 大熊猫 迁移 公告"
              className="w-full h-9 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white focus:border-[var(--ink-primary)] focus:outline-none"
            />
          </div>
        )}

        {mode === 'hybrid' && (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 pt-1">
            <div className="md:col-span-5 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="library-panda-select" className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                  关联资料库熊猫（可选）
                </label>
                <button
                  type="button"
                  disabled={!canLaunch}
                  title={canLaunch ? '新增一条隔离资料库熊猫基准记录' : '只读账号仅支持查看'}
                  onClick={() => {
                    setPandaFormError(null);
                    setPandaModalOpen(true);
                  }}
                  className="text-[12px] font-medium text-[var(--ink-primary)] underline underline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  + 新增资料库熊猫
                </button>
              </div>
              <select
                id="library-panda-select"
                value={selectedPandaId}
                onChange={(e) => handleSelectLibraryPanda(e.target.value)}
                className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[13px] focus:border-[var(--ink-primary)] focus:outline-none"
              >
                <option value="">（不限定 / 手动输入目标）</option>
                {pandas.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.studbook_id ? ` · 谱系号 ${p.studbook_id}` : ''} · v{p.version}
                  </option>
                ))}
              </select>
              {selectedPanda && (
                <div className="mt-1.5 p-2.5 rounded-[4px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[12px] space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[var(--ink-primary)]">
                      当前基线 v{selectedPanda.version}
                      {selectedPanda.current_location ? ` · ${selectedPanda.current_location}` : ''}
                      {selectedPanda.gender ? ` · ${selectedPanda.gender}` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => setLibraryDrawerOpen(true)}
                      className="text-[11.5px] font-medium text-[var(--ink-primary)] underline underline-offset-2"
                    >
                      查看版本历史与回滚 →
                    </button>
                  </div>
                  <p className="text-[var(--ink-secondary)] line-clamp-2">{selectedPanda.summary}</p>
                </div>
              )}
            </div>

            <div className="md:col-span-4 space-y-1">
              <label htmlFor="research-panda-name" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
                目标熊猫名称
              </label>
              <input
                id="research-panda-name"
                type="text"
                value={pandaName}
                onChange={(e) => setPandaName(e.target.value)}
                placeholder="如：和叶 / 花花"
                className="w-full h-9 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white focus:border-[var(--ink-primary)] focus:outline-none"
              />
            </div>

            <div className="md:col-span-3 space-y-1">
              <label htmlFor="research-studbook-id" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
                谱系号（可选）
              </label>
              <input
                id="research-studbook-id"
                type="text"
                value={studbookId}
                onChange={(e) => setStudbookId(e.target.value)}
                placeholder="如：1238"
                className="w-full h-9 px-3 font-mono-num border border-[var(--border-hairline)] rounded-[4px] bg-white focus:border-[var(--ink-primary)] focus:outline-none"
              />
            </div>

            <div className="md:col-span-12 space-y-1">
              <label htmlFor="research-query-input" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
                核验关键词 / 检索问题
              </label>
              <input
                id="research-query-input"
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="如：大熊猫 和叶 性别 最新动态 或 迁移场馆公告"
                className="w-full h-9 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white focus:border-[var(--ink-primary)] focus:outline-none"
              />
            </div>
          </div>
        )}

        {/* Collapsible Trusted Sources Summary & Multi-Select */}
        <div className="border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)]/40">
          <button
            type="button"
            aria-expanded={sourcesExpanded}
            onClick={() => setSourcesExpanded((prev) => !prev)}
            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] rounded-[5px] transition-colors"
          >
            <span className="text-[12.5px] text-[var(--ink-primary)]">
              🛡️ 可信来源 · 已选 <span className="font-mono-num font-medium">{selectedSiteIds.length}/{watchedSites.length}</span> · 默认采集全部已启用的可信网站，无需逐个选择
            </span>
            <span className="text-[12px] text-[var(--ink-secondary)] shrink-0">
              {sourcesExpanded ? '▾' : '▸'}
            </span>
          </button>

          {sourcesExpanded && (
            <div className="px-3.5 pb-3 pt-2 border-t border-[var(--border-hairline)] space-y-2.5 bg-white rounded-b-[5px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12px] text-[var(--ink-secondary)]">
                  勾选本次参与采集的可信来源白名单：
                </span>
                <button
                  type="button"
                  onClick={() => onNavigate('settings', { tab: 'sources' })}
                  className="text-[12px] font-medium text-[var(--ink-primary)] underline underline-offset-2"
                >
                  去设置管理白名单 →
                </button>
              </div>

              {watchedSites.length === 0 ? (
                <p className="text-[12px] text-[var(--ink-secondary)]">
                  {loadingInit ? '正在读取可信来源白名单…' : '暂无已保存的可信来源，可在系统设置中添加。'}
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {watchedSites.map((site) => {
                    const checked = selectedSiteIds.includes(site.id);
                    return (
                      <button
                        key={site.id}
                        type="button"
                        aria-pressed={checked}
                        onClick={() => handleToggleSite(site.id)}
                        className={`px-2.5 py-1 rounded-[4px] border text-[12px] transition-colors flex items-center gap-1.5 ${
                          checked
                            ? 'border-[var(--ink-primary)] bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                            : 'border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        <span>{site.name}</span>
                        <span className="font-mono-num text-[11px] opacity-75">
                          {site.trust_tier === 'A_official'
                            ? '官方'
                            : site.trust_tier === 'B_media'
                              ? '媒体'
                              : '补充'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Page Budget Limit: 20 / 100 / 500 / 1000 + Custom 1-1000 */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
              本次网页采集上限
            </span>
            <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="本次网页采集上限">
              {MAX_PAGE_PRESETS.map((preset) => {
                const active = maxPages === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      setMaxPages(preset);
                      setMaxPagesInput(String(preset));
                    }}
                    className={`h-8 px-3 rounded-[4px] border font-mono-num text-[12.5px] transition-colors ${
                      active
                        ? 'border-[var(--ink-primary)] bg-[var(--surface-selected)] text-[var(--ink-primary)] font-semibold'
                        : 'border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    {preset} 页
                  </button>
                );
              })}

              <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]">
                <span>自定义</span>
                <input
                  id="research-max-pages"
                  aria-label="自定义采集上限（1–1000 页）"
                  type="number"
                  min={1}
                  max={1000}
                  value={maxPagesInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setMaxPagesInput(raw);
                    const parsed = Number(raw);
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000) {
                      setMaxPages(Math.round(parsed));
                    }
                  }}
                  onBlur={() => {
                    const parsed = Number(maxPagesInput);
                    const clamped = Number.isFinite(parsed)
                      ? Math.min(1000, Math.max(1, Math.round(parsed)))
                      : 100;
                    setMaxPages(clamped);
                    setMaxPagesInput(String(clamped));
                  }}
                  className="w-20 h-8 px-2 border border-[var(--border-hairline)] rounded-[4px] bg-white font-mono-num text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none"
                />
                <span>页</span>
              </label>
            </div>
          </div>
          <p className="text-[11.5px] text-[var(--ink-secondary)]">
            达到预算上限、没有新增内容或遍历完成时自动停止
          </p>
        </div>

        {/* Collapsible Advanced Params (Direct URLs) */}
        <details className="border border-[var(--border-hairline)] rounded-[4px] px-3.5 py-2.5">
          <summary className="cursor-pointer text-[12.5px] font-medium text-[var(--ink-primary)]">
            指定网页地址直采（每行一条网址）
          </summary>
          <div className="mt-2.5 space-y-1.5">
            <textarea
              aria-label="临时直采网页链接"
              rows={3}
              value={directUrlsText}
              onChange={(e) => setDirectUrlsText(e.target.value)}
              placeholder={'https://www.panda.org.cn/...\nhttps://www.news.cn/...'}
              className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] font-mono-num text-[12px] bg-white focus:border-[var(--ink-primary)] focus:outline-none"
            />
            <p className="text-[11.5px] text-[var(--ink-secondary)]">
              所有直采链接须为公网 HTTP/HTTPS 地址（自动拦截内网/回环 SSRF）。
            </p>
          </div>
        </details>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-[var(--border-hairline)]">
          <span className="text-[12px] text-[var(--ink-secondary)]">
            {!canLaunch ? '只读账号仅支持查看' : '发起后将异步抓取页面原文并自动与隔离资料库比对分流。'}
          </span>
          <button
            type="button"
            disabled={!canLaunch || submitting}
            onClick={handleStartRun}
            title={canLaunch ? '启动 AI 主动搜索与网页原文核验' : '只读账号仅支持查看'}
            className="h-9 px-5 rounded-[4px] bg-[var(--ink-primary)] text-white text-[13px] font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
          >
            {submitting ? '正在提交采集任务…' : '开始主动采集'}
          </button>
        </div>
      </section>

      {/* Section 2: History Runs List */}
      <section aria-label="历史采集记录" className="border border-[var(--border-hairline)] rounded-[6px] bg-white">
        <div className="px-4 py-3 flex items-center justify-between gap-3 border-b border-[var(--border-hairline)]">
          <button
            type="button"
            onClick={() => setHistoryOpen((prev) => !prev)}
            className="text-[13.5px] font-semibold text-[var(--ink-primary)] hover:opacity-80"
          >
            历史采集记录 ({historyRuns.length}) {historyOpen ? '▾' : '▸'}
          </button>
          <span className="text-[12px] text-[var(--ink-secondary)]">
            点击任一记录查看抓取原文、入待发布与冲突明细
          </span>
        </div>

        {historyOpen && (
          <div className="divide-y divide-[var(--border-hairline)]">
            {historyRuns.length === 0 ? (
              <p className="px-4 py-5 text-[12.5px] text-[var(--ink-secondary)]">
                暂无主动采集历史记录，可在上方发起首次搜索或网站巡检。
              </p>
            ) : (
              historyRuns.slice(0, 8).map((run) => {
                const selected = activeRun?.id === run.id;
                return (
                  <div
                    key={run.id}
                    className={`w-full px-4 py-2.5 flex flex-wrap items-center gap-2 transition-colors ${
                      selected ? 'bg-[var(--surface-selected)]' : 'hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void loadRunDetail(run.id)}
                      className="min-w-0 flex-1 text-left flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex flex-wrap items-baseline gap-2">
                        <span className="font-medium text-[var(--ink-primary)] truncate">
                          {run.panda_name ? `「${run.panda_name}」` : ''}
                          {run.query || '定向网站采集'}
                        </span>
                        <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                          {MODE_LABELS[run.mode] ?? '主动采集'} · {SEARCH_PROVIDER_NAMES[run.search_provider] ?? run.search_provider}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 text-[12px] shrink-0">
                        <span className="font-mono-num text-[var(--ink-secondary)]">
                          抓取 {run.counts.fetched} 页 · 自动更新 {run.counts.auto_updated ?? 0} · 冲突 {run.counts.conflicts} · 待发布{' '}
                          {run.counts.publish_queued} · 新个体线索 {run.counts.new_panda_candidates ?? 0} · 去重跳过{' '}
                          {run.counts.dedupe_skipped ?? 0}
                        </span>
                        <span
                          className={
                            run.status === 'failed'
                              ? 'text-[var(--status-conflict)] font-medium'
                              : run.status === 'completed'
                                ? 'text-[var(--status-update)] font-medium'
                                : 'text-[var(--status-verify)] font-medium'
                          }
                        >
                          {run.status === 'completed'
                            ? '已完成'
                            : run.status === 'failed'
                              ? '失败'
                              : '进行中'}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('agent-center', { runId: run.id })}
                      className="shrink-0 text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline underline-offset-2"
                    >
                      查看 AI 协作与证据图谱 →
                    </button>
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Section 3: Live Progress & 3 Result Views */}
      {activeRun && (
        <section
          aria-label="采集实时进度与结果透视"
          className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
                采集结果透视 · {activeRun.panda_name || activeRun.query || MODE_LABELS[activeRun.mode]}
              </h2>
              <p className="mt-0.5 font-mono-num text-[12px] text-[var(--ink-secondary)]">
                引擎 {SEARCH_PROVIDER_NAMES[activeRun.search_provider] ?? activeRun.search_provider} · 模型 Tokens {activeRun.model_tokens} · 创建于 {formatDateTime(activeRun.created_at)}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {activeRun.status === 'completed' && canLaunch && (
                <button
                  type="button"
                  disabled={retriaging}
                  onClick={() => void handleRetriage()}
                  title="保留已抓取页面并优先复用页面缓存，重新执行中文字段标准化、身份聚合匹配与分流"
                  className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {retriaging ? '正在复核重算…' : '复核重算（复用缓存）'}
                </button>
              )}
              <span
                className={`text-[12.5px] font-medium ${
                  activeRun.status === 'failed'
                    ? 'text-[var(--status-conflict)]'
                    : activeRun.status === 'completed'
                      ? 'text-[var(--status-update)]'
                      : 'text-[var(--status-verify)]'
                }`}
              >
                {activeRun.status === 'completed'
                  ? '采集与核验已完成'
                  : activeRun.status === 'failed'
                    ? `执行失败：${activeRun.error ?? '未知错误'}`
                    : '后台执行中（自动轮询进度）…'}
              </span>
            </div>
          </div>

          {/* 5-Stage Progress Strip */}
          <div aria-label="五阶段执行进度" className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {STAGES.map((st, idx) => {
              const reached = currentStageIndex >= idx;
              const isCurrent = activeRun.current_stage === st.key;
              return (
                <div
                  key={st.key}
                  className={`px-3 py-2 rounded-[4px] border text-[12px] ${
                    activeRun.current_stage === 'failed' && idx === 0
                      ? 'border-[var(--status-conflict)] text-[var(--status-conflict)]'
                      : isCurrent
                        ? 'border-[var(--ink-primary)] bg-[var(--surface-selected)] font-semibold text-[var(--ink-primary)]'
                        : reached
                          ? 'border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--status-update)]'
                          : 'border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]'
                  }`}
                >
                  <span className="font-mono-num mr-1">0{idx + 1}</span>
                  <span>{st.label}</span>
                </div>
              );
            })}
          </div>

          {/* Result Metric Cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">抓取成功页数</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold">
                {activeRun.counts.fetched}
                <span className="ml-1.5 text-[12px] font-normal text-[var(--ink-secondary)]">
                  / 发现 {activeRun.counts.discovered}
                </span>
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">已自动更新业务库</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--status-update)]">
                {activeRun.counts.auto_updated ?? 0}
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">入小程序待发布队列</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--status-update)]">
                {activeRun.counts.publish_queued}
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">冲突待人工审核</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--status-conflict)]">
                {activeRun.counts.conflicts}
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">缺证据待核实</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--status-verify)]">
                {activeRun.counts.needs_verification}
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">新个体建档线索</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--ink-primary)]">
                {activeRun.counts.new_panda_candidates ?? 0}
              </div>
            </div>

            <div className="p-3.5 border border-[var(--border-hairline)] rounded-[5px]">
              <div className="text-[12px] text-[var(--ink-secondary)]">幂等去重跳过</div>
              <div className="mt-1 font-mono-num text-[22px] font-semibold text-[var(--ink-secondary)]">
                {activeRun.counts.dedupe_skipped ?? 0}
              </div>
            </div>
          </div>

          {/* 3-View Result Tabs */}
          <div
            role="tablist"
            aria-label="采集结果视图"
            className="flex flex-wrap items-center gap-6 border-b border-[var(--border-hairline)]"
          >
            {[
              { key: 'issues' as ResultViewTab, label: `冲突、待核实与新个体 (${issueFacts.length})` },
              { key: 'published' as ResultViewTab, label: `已入待发布 (${publishedFacts.length})` },
              { key: 'pages' as ResultViewTab, label: `网页抓取与原文 (${activeRun.pages.length})` },
            ].map((t) => {
              const selected = resultTab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setResultTab(t.key)}
                  className={`pb-2 text-[13px] border-b-2 -mb-px transition-colors whitespace-nowrap ${
                    selected
                      ? 'border-[var(--ink-primary)] text-[var(--ink-primary)] font-semibold'
                      : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>

          {/* View 1: Fetched Web Pages & Snippet vs Excerpt */}
          {resultTab === 'pages' && (
            <div className="space-y-3">
              {activeRun.pages.length === 0 ? (
                <p className="text-[12.5px] text-[var(--ink-secondary)] py-4">
                  当前任务暂无网页抓取记录。
                </p>
              ) : (
                activeRun.pages.map((p) => (
                  <article
                    key={p.id}
                    className="p-4 border border-[var(--border-hairline)] rounded-[5px] space-y-2.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[13.5px] text-[var(--ink-primary)]">
                            {p.title || p.domain}
                          </span>
                          <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] text-[11px] text-[var(--ink-secondary)]">
                            {DISCOVERY_LABELS[p.discovery_method] ?? p.discovery_method}
                          </span>
                          {p.is_watched_site && (
                            <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] text-[11px] font-medium text-[var(--status-update)]">
                              关注站点{p.site_name ? ` · ${p.site_name}` : ''}
                            </span>
                          )}
                          {(p.trust_tier === 'C_community' ||
                            p.site_trust_tier === 'C_community' ||
                            (p.site_name && siteTrustByName.get(p.site_name) === 'C_community')) && (
                            <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                              补充来源
                            </span>
                          )}
                        </div>
                        <a
                          href={p.url}
                          target="_blank"
                          rel="noreferrer"
                          className="block font-mono-num text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline break-all"
                        >
                          {p.url}
                        </a>
                      </div>

                      <div className="text-right text-[12px] shrink-0">
                        <div
                          className={
                            p.fetch_status === 'fetched'
                              ? 'text-[var(--status-update)] font-medium'
                              : 'text-[var(--status-conflict)] font-medium'
                          }
                        >
                          {p.fetch_status === 'fetched' ? '正文抓取成功' : `抓取失败：${p.fetch_error ?? '异常'}`}
                        </div>
                        <div className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                          来源发布时间：{p.published_at ?? p.published_on ?? '暂无发布日期'}
                        </div>
                      </div>
                    </div>

                    {(() => {
                      const hasSnippet = Boolean(p.snippet && p.snippet.trim().length > 0);
                      return (
                        <div className={`grid grid-cols-1 ${hasSnippet ? 'md:grid-cols-2' : ''} gap-3 pt-1 text-[12px]`}>
                          {hasSnippet && (
                            <div className="p-2.5 bg-[var(--surface-subtle)] border border-[var(--border-hairline)] rounded-[4px] space-y-1">
                              <div className="font-medium text-[var(--ink-secondary)]">
                                搜索引擎摘要（Snippet，仅供参考线索）
                              </div>
                              <p className="text-[var(--ink-secondary)] leading-relaxed break-words">
                                {p.snippet}
                              </p>
                            </div>
                          )}

                          <div className="p-2.5 bg-white border border-[var(--border-hairline)] rounded-[4px] space-y-1">
                            <div className="font-medium text-[var(--ink-primary)]">
                              真实抓取正文节选（Verbatim Source）
                            </div>
                            <p className="text-[var(--ink-primary)] leading-relaxed whitespace-pre-wrap break-words">
                              {p.content_excerpt || '未提取到可用正文内容'}
                            </p>
                          </div>
                        </div>
                      );
                    })()}
                  </article>
                ))
              )}
            </div>
          )}

          {/* View 2: Facts Sent to Publish Queue */}
          {resultTab === 'published' && (
            <div className="space-y-3">
              <div
                role="note"
                className="p-3 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12px] text-[var(--ink-secondary)]"
              >
                无冲突且逐字溯源通过的事实会<strong className="text-[var(--ink-primary)]">自动更新本地隔离业务库</strong>，同时写入小程序待发布队列等待人工抽查/导出。<strong className="text-[var(--ink-primary)]">自动更新业务库不等于已发布至线上小程序。</strong>
              </div>
              {publishedFacts.length === 0 ? (
                <p className="text-[12.5px] text-[var(--ink-secondary)] py-4">
                  当前采集暂无直接进入待发布队列的无冲突更新。
                </p>
              ) : (
                <>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => onNavigate('export')}
                      className="px-3.5 py-1.5 rounded-[4px] bg-[var(--status-update)] text-white text-[12.5px] font-medium hover:opacity-90"
                    >
                      前往小程序待发布队列与导出 →
                    </button>
                  </div>
                  {publishedFacts.map((fact) => (
                    <article
                      key={fact.id}
                      className="p-4 border border-[var(--border-hairline)] rounded-[5px] space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--ink-primary)]">
                            {fact.panda_name} · {CATEGORY_LABELS[fact.category] ?? fact.category}
                          </span>
                          <EvidenceTierBadge tier={fact.evidence_tier} />
                          <CorroborationBadge fact={fact} />
                          {(fact.trust_tier === 'C_community' ||
                            fact.site_trust_tier === 'C_community' ||
                            siteTrustByName.get(fact.source_name) === 'C_community') && (
                            <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                              补充来源
                            </span>
                          )}
                          {fact.business_applied !== false && (
                            <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--status-update)] text-[11px] font-medium text-[var(--status-update)]">
                              已自动更新本地隔离业务库
                              {fact.business_version != null ? ` v${fact.business_version}` : ''}
                            </span>
                          )}
                          <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] text-[11px] text-[var(--status-verify)]">
                            小程序队列：待发布审批
                          </span>
                        </div>
                        <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                          来源：{fact.source_name}
                        </span>
                      </div>
                      <p className="text-[13.5px] font-medium text-[var(--ink-primary)]">
                        {fact.fact_statement}
                      </p>
                      <StructuredFieldsTags fields={fact.structured_fields} />
                      <SemanticTimeBadges
                        eventTime={fact.event_time}
                        validFrom={fact.valid_from}
                        publishedAt={fact.published_at}
                        publishedOn={fact.published_on}
                      />
                      <blockquote className="pl-3 border-l-2 border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)]">
                        原文原句：「{fact.verbatim_quote}」
                      </blockquote>
                      <a
                        href={fact.source_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-block font-mono-num text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline break-all"
                      >
                        {fact.source_url}
                      </a>
                    </article>
                  ))}
                </>
              )}
            </div>
          )}

          {/* View 3: Conflicts & Needs Verification */}
          {resultTab === 'issues' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2.5">
                {[
                  { key: 'all' as const, label: '全部待处理', count: issueFacts.length },
                  { key: 'conflict_review' as const, label: '冲突待裁决', count: conflictFacts.length },
                  { key: 'needs_verification' as const, label: '缺证据待核实', count: needsVerificationFacts.length },
                  { key: 'new_panda_candidate' as const, label: '新个体建档线索', count: newPandaCandidateFacts.length },
                ].map((tab) => {
                  const active = triageFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setTriageFilter(tab.key)}
                      className={`px-2.5 py-1 rounded-[4px] text-[12px] font-medium transition-colors ${
                        active
                          ? 'bg-[var(--ink-primary)] text-white'
                          : 'bg-[var(--surface-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      {tab.label} ({tab.count})
                    </button>
                  );
                })}
              </div>

              {filteredIssueFacts.length === 0 ? (
                <p className="text-[12.5px] text-[var(--ink-secondary)] py-4">
                  当前筛选下暂无待处理记录。
                </p>
              ) : (
                filteredIssueFacts.map((fact) => {
                  const isConflict = fact.triage_outcome === 'conflict_review';
                  const isNewPandaCandidate = fact.triage_outcome === 'new_panda_candidate';
                  const isCommunitySource =
                    fact.trust_tier === 'C_community' ||
                    fact.site_trust_tier === 'C_community' ||
                    siteTrustByName.get(fact.source_name) === 'C_community';
                  return (
                    <article
                      key={fact.id}
                      className="p-4 border border-[var(--border-hairline)] rounded-[5px] space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`text-[12.5px] font-semibold ${
                              isConflict
                                ? 'text-[var(--status-conflict)]'
                                : isNewPandaCandidate
                                  ? 'text-[var(--ink-primary)]'
                                  : 'text-[var(--status-verify)]'
                            }`}
                          >
                            {isConflict
                              ? '冲突待人工审核'
                              : isNewPandaCandidate
                                ? '新个体建档线索'
                                : '缺证据待核实'}
                          </span>
                          <span className="font-medium text-[var(--ink-primary)]">
                            {fact.panda_name} · {CATEGORY_LABELS[fact.category] ?? fact.category}
                          </span>
                          <EvidenceTierBadge tier={fact.evidence_tier} />
                          <CorroborationBadge fact={fact} />
                          {isCommunitySource && (
                            <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[11px] font-medium text-[var(--ink-secondary)]">
                              补充来源
                            </span>
                          )}
                          {fact.redline_flags.map((rf) => (
                            <span
                              key={rf}
                              className="px-1.5 py-0.5 rounded-[3px] border border-[var(--status-conflict)] text-[11px] text-[var(--status-conflict)]"
                            >
                              {REDLINE_LABELS[rf] ?? rf}
                            </span>
                          ))}
                        </div>

                        {isConflict && (
                          <button
                            type="button"
                            onClick={() => onNavigate('review')}
                            className="px-3 py-1 rounded-[4px] border border-[var(--ink-primary)] text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                          >
                            去冲突审核 →
                          </button>
                        )}
                      </div>

                      <p className="text-[13px] text-[var(--ink-primary)]">{fact.fact_statement}</p>
                      <StructuredFieldsTags fields={fact.structured_fields} />
                      <SemanticTimeBadges
                        eventTime={fact.event_time}
                        validFrom={fact.valid_from}
                        publishedAt={fact.published_at}
                        publishedOn={fact.published_on}
                      />
                      <div className="text-[12px] text-[var(--ink-secondary)]">
                        分流原因：{TRIAGE_REASON_LABELS[fact.triage_reason] ?? fact.triage_reason}
                        {' · '}
                        原话核实：{fact.quote_grounded ? '通过（正文逐字匹配）' : '未匹配正文'}
                      </div>
                      {fact.verbatim_quote &&
                        (isPredominantlyChinese(fact.fact_statement) ? (
                          <details className="border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)]/50">
                            <summary className="cursor-pointer px-3 py-1.5 text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]">
                              查看外文证据原文
                            </summary>
                            <blockquote className="mx-3 mb-2.5 pl-3 border-l-2 border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)] leading-relaxed break-words">
                              「{fact.verbatim_quote}」
                            </blockquote>
                          </details>
                        ) : (
                          <blockquote className="pl-3 border-l-2 border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)]">
                            「{fact.verbatim_quote}」
                          </blockquote>
                        ))}
                      <div className="text-[11.5px] font-mono-num text-[var(--ink-secondary)]">
                        {fact.source_name} ·{' '}
                        <a
                          href={fact.source_url}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          {fact.source_url}
                        </a>
                      </div>
                    </article>
                  );
                })
              )}

              {unchangedFacts.length > 0 && (
                <div className="pt-2 border-t border-[var(--border-hairline)]">
                  <button
                    type="button"
                    onClick={() => setShowUnchanged((v) => !v)}
                    className="flex items-center justify-between w-full px-3 py-2 rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    <span>已去重或未变化 ({unchangedFacts.length})</span>
                    <span>{showUnchanged ? '收起 ▲' : '展开 ▼'}</span>
                  </button>
                  {showUnchanged && (
                    <div className="mt-2 space-y-2">
                      {unchangedFacts.map((fact) => (
                        <article
                          key={fact.id}
                          className="p-3 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)]/50 space-y-1 text-[12.5px]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-[var(--ink-primary)]">
                              {fact.panda_name} · {CATEGORY_LABELS[fact.category] ?? fact.category}
                            </span>
                            <span className="text-[11.5px] text-[var(--ink-secondary)]">
                              未变化
                            </span>
                          </div>
                          <p className="text-[var(--ink-secondary)]">{fact.source_name}</p>
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Modal: + 新增资料库熊猫 */}
      {pandaModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="新增资料库熊猫"
          className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4"
          onClick={() => setPandaModalOpen(false)}
        >
          <form
            onSubmit={handleCreatePanda}
            className="w-full max-w-[460px] bg-white border border-[var(--border-hairline)] rounded-[6px] p-5 space-y-3.5 text-[13px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold">新增隔离资料库熊猫</h3>
              <button
                type="button"
                onClick={() => setPandaModalOpen(false)}
                className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                关闭
              </button>
            </div>

            {pandaFormError && (
              <p role="alert" className="text-[12.5px] text-[var(--status-conflict)]">
                {pandaFormError}
              </p>
            )}

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">名称 *</span>
                <input
                  type="text"
                  required
                  value={newPandaName}
                  onChange={(e) => setNewPandaName(e.target.value)}
                  placeholder="如：和叶"
                  className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">谱系号</span>
                <input
                  type="text"
                  value={newPandaStudbook}
                  onChange={(e) => setNewPandaStudbook(e.target.value)}
                  placeholder="如：1238"
                  className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px] font-mono-num"
                />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">性别</span>
                <input
                  type="text"
                  value={newPandaGender}
                  onChange={(e) => setNewPandaGender(e.target.value)}
                  placeholder="雄性/雌性"
                  className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">出生日期</span>
                <input
                  type="text"
                  value={newPandaBirth}
                  onChange={(e) => setNewPandaBirth(e.target.value)}
                  placeholder="2020-07-04"
                  className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px] font-mono-num"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">别名</span>
                <input
                  type="text"
                  value={newPandaAliases}
                  onChange={(e) => setNewPandaAliases(e.target.value)}
                  placeholder="逗号分隔"
                  className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px]"
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">现居场馆</span>
              <input
                type="text"
                value={newPandaLocation}
                onChange={(e) => setNewPandaLocation(e.target.value)}
                placeholder="如：成都大熊猫繁育研究基地"
                className="w-full h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">基准摘要 *</span>
              <textarea
                rows={3}
                required
                value={newPandaSummary}
                onChange={(e) => setNewPandaSummary(e.target.value)}
                placeholder="用于对比候选事实的现库基础陈述"
                className="w-full px-2.5 py-2 border border-[var(--border-hairline)] rounded-[4px] resize-none"
              />
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPandaModalOpen(false)}
                className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] text-[var(--ink-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={savingPanda}
                className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium disabled:opacity-50"
              >
                {savingPanda ? '正在保存…' : '保存熊猫记录'}
              </button>
            </div>
          </form>
        </div>
      )}
      <PandaLibraryDrawer
        open={libraryDrawerOpen}
        pandas={pandas}
        initialPandaId={selectedPandaId || pandas[0]?.id}
        onClose={() => setLibraryDrawerOpen(false)}
        onPandaUpdated={handlePandaUpdated}
      />
    </div>
  );
};
