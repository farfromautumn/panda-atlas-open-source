import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  Globe2,
  Loader2,
  Newspaper,
  ScrollText,
  Search,
  Settings2,
  Sparkles,
  Square,
} from 'lucide-react';

import {
  AdminLoginGate,
  AdminPageHeader,
  AdminShell,
  ReadonlyNotice,
  formatDateTime,
} from '@/components/admin/AdminShell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { researchApi } from '@/services/researchApi';
import { guestCollectionApi, guestMessage, type GuestPreset, type GuestStatus } from '@/services/guestCollectionApi';
import { canAccessOfficialScope, canTriggerPaidVerification, isDemoBrowseIdentity, isViewerRole, useSessionStore } from '@/services/sessionStore';
import type {
  CreateResearchRunPayload,
  OperationsSummary,
  ResearchMode,
  ResearchRunDetail,
  ResearchRunSummary,
  WatchedSite,
} from '@/types/research';
import type { NavigateOptions, WorkbenchRoute } from '@/types/verification';

interface AdminCollectPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const OFFICIAL_FALLBACK_IDS = [
  'site_chengdu_base',
  'site_forestry_gov',
  'site_panda_center',
  'site_cwca',
  'site_cqzoo',
  'site_pandaworld',
  'site_beijingzoo',
];

const MODE_LABELS: Record<ResearchMode, string> = {
  site_crawl: '从关注网站白名单采集',
  keyword_search: '按关键词搜索全网',
  hybrid: '搜索 + 指定熊猫混合采集',
};

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '正在采集与核验',
  stopping: '正在停止（保留已采集结果）',
  stopped: '已按请求停止',
  completed: '本次采集已完成',
  failed: '本次采集未完成',
};

const EVENT_ACTOR_LABELS: Record<string, string> = {
  system: '系统',
  crawler: '采集器',
  screener: '事实提取',
  supervisor: '主控 Agent',
  retrieval_agent: '检索 Agent',
  review_agent: '审核 Agent',
};

const EVENT_ACTOR_STYLES: Record<string, 'muted' | 'outline' | 'secondary' | 'default' | 'amber'> = {
  system: 'muted',
  crawler: 'outline',
  screener: 'secondary',
  supervisor: 'default',
  retrieval_agent: 'amber',
  review_agent: 'secondary',
};

function formatClock(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '--:--:--'
    : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function isFinishedStatus(status?: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped';
}

export function AdminCollectPage({ onNavigate: _onNavigate }: AdminCollectPageProps) {
  const { auth, health } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const viewerOnly = health?.mirrorReadOnly || isViewerRole(auth.user);
  const canTrigger = canTriggerPaidVerification(auth.user) && !viewerOnly;
  const guestMode = Boolean(health?.demoCollectionEnabled) && !auth.accessToken && isDemoBrowseIdentity(auth.user);
  const [guestStatus, setGuestStatus] = useState<GuestStatus | null>(null);
  const guestRun = guestMode ? guestStatus?.run : null;
  const guestRunning = guestRun?.status === 'running';
  const [guestStarting, setGuestStarting] = useState<GuestPreset | ''>('');
  const [guestError, setGuestError] = useState('');
  const [guestPollError, setGuestPollError] = useState('');
  const [guestRunId, setGuestRunId] = useState<number>();

  const [sites, setSites] = useState<WatchedSite[]>([]);
  const [summary, setSummary] = useState<OperationsSummary | null>(null);
  const [run, setRun] = useState<ResearchRunSummary | ResearchRunDetail | null>(null);
  const [runId, setRunId] = useState('');
  const [lastRun, setLastRun] = useState<ResearchRunSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState('');
  const submitting = useRef(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [pollError, setPollError] = useState('');
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const followLog = useRef(true);
  const logViewport = useRef<HTMLDivElement | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [mode, setMode] = useState<ResearchMode>('site_crawl');
  const [query, setQuery] = useState('');
  const [pandaQuery, setPandaQuery] = useState('');
  const [maxPages, setMaxPages] = useState(20);
  const [poolPages, setPoolPages] = useState(0);
  const [selectedSiteIds, setSelectedSiteIds] = useState<string[]>([]);
  const [stopStrategy, setStopStrategy] = useState<'adaptive' | 'fixed'>('adaptive');

  const officialSites = useMemo(
    () => sites.filter((site) => site.trust_tier === 'A_official' && site.crawl_enabled),
    [sites],
  );
  const supplementalSites = useMemo(
    () => sites.filter((site) => site.trust_tier !== 'A_official' && site.crawl_enabled),
    [sites],
  );
  const whitelistSites = useMemo(() => sites.filter((site) => site.crawl_enabled), [sites]);
  const officialIds = officialSites.length ? officialSites.map((site) => site.id) : OFFICIAL_FALLBACK_IDS;

  useEffect(() => {
    if (!canRead || guestMode) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError('');
    Promise.allSettled([
      researchApi.listWatchedSites(),
      researchApi.getOperationsSummary(),
      researchApi.listResearchRuns(1),
    ])
      .then(([siteResult, summaryResult, runResult]) => {
        if (!active) return;
        if (siteResult.status === 'fulfilled') {
          setSites(siteResult.value);
          setSelectedSiteIds(
            (siteResult.value ?? [])
              .filter((site) => site.trust_tier === 'A_official' && site.crawl_enabled)
              .map((site) => site.id),
          );
        }
        if (summaryResult.status === 'fulfilled') setSummary(summaryResult.value);
        if (runResult.status === 'fulfilled') {
          setLastRun(runResult.value[0] ?? null);
          const status = runResult.value[0]?.status;
          if (status === 'queued' || status === 'running' || status === 'stopping') {
            setRunId(runResult.value[0].id);
            setRun(runResult.value[0]);
          }
        }
        if ([siteResult, summaryResult, runResult].every((item) => item.status === 'rejected')) {
          const reason = siteResult.status === 'rejected' ? siteResult.reason : null;
          setLoadError(reason instanceof Error ? reason.message : '暂时无法读取工作区配置。');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [canRead, guestMode, loadAttempt]);

  useEffect(() => {
    if (!guestMode) {
      setGuestStatus(null);
      setGuestError('');
      setGuestPollError('');
      setGuestRunId(undefined);
      return;
    }
    if (guestStarting) return;
    let active = true;
    let timer = 0;
    const poll = async () => {
      try {
        const status = await guestCollectionApi.status(guestRunId);
        if (!active) return;
        setGuestStatus(status);
        setGuestPollError('');
        setGuestError((message) => message === guestMessage('demo_collection_busy') ? '' : message);
      } catch (err) {
        if (!active) return;
        setGuestPollError((err as Error).message);
      }
      timer = window.setTimeout(poll, 1600);
    };
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [guestMode, guestStarting, guestRunId, loadAttempt]);

  useEffect(() => {
    if (!runId || !canRead || guestMode) return;
    let active = true;
    let timer = 0;
    const poll = async () => {
      try {
        const detail = await researchApi.getResearchRunDetail(runId);
        if (!active) return;
        setPollError('');
        setRun(detail);
        if (isFinishedStatus(detail.status)) {
          setRunId('');
          setLastRun(detail);
          setStarting('');
          setStopping(false);
          return;
        }
      } catch (err) {
        if (!active) return;
        setPollError((err as Error).message || '读取采集进度失败。');
      }
      timer = window.setTimeout(poll, 1600);
    };
    poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [runId, canRead, guestMode]);

  useEffect(() => {
    if (!canRead || guestMode || !lastRun || run || runId) return;
    let active = true;
    researchApi.getResearchRunDetail(lastRun.id)
      .then((detail) => {
        if (active) setLastRun(detail);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [canRead, guestMode, lastRun?.id, run, runId]);

  const start = async (preset: string, payload: CreateResearchRunPayload) => {
    if (!canTrigger || submitting.current || runId || loading || loadError) return;
    submitting.current = true;
    setStarting(preset);
    setError('');
    try {
      const created = await researchApi.createResearchRun({ ...payload, stop_strategy: stopStrategy });
      setRun(created);
      setRunId(created.id);
      setLastRun(created);
    } catch (err) {
      setError((err as Error).message || '启动采集失败，请稍后重试。');
      setStarting('');
    } finally {
      submitting.current = false;
    }
  };

  const startGuest = async (preset: GuestPreset) => {
    if (!guestMode || !guestStatus || guestStatus.blocker || guestPollError || submitting.current) return;
    submitting.current = true;
    setGuestStarting(preset);
    setGuestError('');
    try {
      const created = await guestCollectionApi.start(preset);
      setGuestRunId(undefined);
      setGuestStatus({ ...guestStatus, run: created, remaining: created.remaining });
    } catch (err) {
      setGuestError((err as Error).message);
      setLoadAttempt((value) => value + 1);
    } finally {
      submitting.current = false;
      setGuestStarting('');
    }
  };

  const startLatestNews = () =>
    guestMode ? startGuest('latest') : start('latest', {
      mode: 'hybrid',
      query: '大熊猫 最新消息 官方发布',
      max_pages: 20,
      supplemental_pool_pages: 0,
    });

  const startOfficialSources = () =>
    guestMode ? startGuest('official') : start('official', {
      mode: 'site_crawl',
      site_ids: officialIds,
      max_pages: 20,
      supplemental_pool_pages: 0,
    });

  const startPanda = (event: FormEvent) => {
    event.preventDefault();
    const value = pandaQuery.trim();
    if (!value) {
      setError('请先输入熊猫名字或谱系号。');
      return;
    }
    const payload: CreateResearchRunPayload = {
      mode: 'hybrid',
      max_pages: 20,
      supplemental_pool_pages: 0,
    };
    if (/^\d+$/.test(value)) payload.studbook_id = value;
    else payload.panda_name = value;
    start('panda', payload);
  };

  const startAdvanced = () => {
    const payload: CreateResearchRunPayload = {
      mode,
      max_pages: Math.min(1000, Math.max(1, Math.round(maxPages) || 20)),
      supplemental_pool_pages: Math.min(100, Math.max(0, Math.round(poolPages) || 0)),
    };
    if (mode !== 'site_crawl' && query.trim()) payload.query = query.trim();
    if (mode !== 'keyword_search' && selectedSiteIds.length === 0) {
      setError('请至少选择一个关注网站白名单来源，或切换为按关键词搜索。');
      return;
    }
    if (mode !== 'keyword_search' && selectedSiteIds.length) payload.site_ids = selectedSiteIds;
    if (mode === 'keyword_search' && !payload.query) {
      setError('按关键词搜索时，请填写搜索关键词。');
      return;
    }
    start('advanced', payload);
  };

  const counts = (run?.counts ?? lastRun?.counts) as ResearchRunSummary['counts'] | undefined;
  const visibleRun = guestMode ? null : run ?? lastRun;
  const stageItems = [
    { label: '发现网页', value: counts?.discovered ?? 0 },
    { label: '抓取原文', value: counts?.fetched ?? 0 },
    { label: 'AI 核验', value: counts?.facts_extracted ?? 0 },
    {
      label: '进入待办',
      value:
        (counts?.conflicts ?? 0) +
        (counts?.needs_verification ?? 0) +
        (counts?.publish_queued ?? 0) +
        (counts?.auto_updated ?? 0),
    },
  ];
  const running = Boolean(runId);
  const startDisabled = !canTrigger || Boolean(starting) || running || loading || Boolean(loadError);
  const presetDisabled = guestMode
    ? !guestStatus || Boolean(guestStatus.blocker || guestRunning || guestStarting || guestPollError)
    : startDisabled;
  const canStop = canTrigger && Boolean(run) && (run?.status === 'queued' || run?.status === 'running') && !stopping;
  const events = run?.events ?? [];
  const latestEvent = events.length ? events[events.length - 1] : null;
  const visibleCost = visibleRun?.cost_rmb;
  const costLabel =
    visibleCost != null
      ? `¥${visibleCost.toFixed(2)}`
      : visibleRun && isFinishedStatus(visibleRun.status)
        ? '历史批次未单算'
        : running
          ? '计费中…'
          : '¥0.00';

  const stopRun = async () => {
    const target = run?.id ?? runId;
    if (!target || stopping) return;
    setStopping(true);
    setError('');
    try {
      await researchApi.cancelResearchRun(target);
      const detail = await researchApi.getResearchRunDetail(target);
      setRun(detail);
      if (isFinishedStatus(detail.status)) {
        setRunId('');
        setLastRun(detail);
        setStopping(false);
      }
    } catch (err) {
      setError((err as Error).message || '停止采集请求未送达，请稍后重试。');
      setStopping(false);
    }
  };

  useEffect(() => {
    if (!logOpen) return;
    const node = logViewport.current;
    if (node && followLog.current) node.scrollTop = node.scrollHeight;
  }, [logOpen, events.length, latestEvent?.id]);

  const onLogScroll = () => {
    const node = logViewport.current;
    if (node) followLog.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
  };

  const budget = summary?.ai_usage;
  const remaining =
    budget?.monthly_limit_cny !== null && budget?.monthly_limit_cny !== undefined
      ? Math.max(0, budget.monthly_limit_cny - budget.estimated_cost_cny)
      : null;

  const toggleSite = (siteId: string) => {
    setSelectedSiteIds((previous) =>
      previous.includes(siteId) ? previous.filter((id) => id !== siteId) : [...previous, siteId],
    );
  };
  const selectAllSites = () => setSelectedSiteIds(whitelistSites.map((site) => site.id));
  const selectOnlyOfficial = () => setSelectedSiteIds(officialSites.map((site) => site.id));
  const selectOnlySupplemental = () => setSelectedSiteIds(supplementalSites.map((site) => site.id));
  const renderSitePill = (site: WatchedSite) => {
    const checked = selectedSiteIds.includes(site.id);
    return (
      <button
        key={site.id}
        type="button"
        onClick={() => toggleSite(site.id)}
        disabled={!canTrigger || mode === 'keyword_search'}
        className={
          'inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-[12px] transition-colors ' +
          (checked
            ? 'border-[#1E3A5F] bg-[#EEF3F9] font-semibold text-[#1E3A5F] shadow-2xs'
            : 'border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-[#0F172A]')
        }
        aria-pressed={checked}
      >
        {checked && <span aria-hidden="true">✓</span>}
        {site.name}
      </button>
    );
  };

  return (
    <AdminShell active="collect">
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <>
          <AdminPageHeader
            eyebrow="第 1 步 · 采集消息"
            title="找到新的熊猫消息"
            description={guestMode
              ? '选择预设即可体验真实抓取，每次最多请求五次来源。'
              : '抓取官方与可信原文并自动抽取候选，确认前不直接发布。'}
            actions={guestMode ? (
              <div className="bg-white flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-full border border-slate-200 px-3 py-1.5 text-[12px] shadow-xs sm:px-4 sm:py-2 sm:text-[12.5px]">
                <CircleDollarSign className="text-primary size-4" />
                {guestStatus ? (
                  <span>
                    体验额度 · 全站剩余 {guestStatus.remaining} / {guestStatus.limit} 次
                  </span>
                ) : (
                  <span className="text-slate-500">正在读取体验额度…</span>
                )}
              </div>
            ) :
              <div className="bg-white flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-full border border-slate-200 px-3 py-1.5 text-[12px] shadow-xs sm:px-4 sm:py-2 sm:text-[12.5px]">
                <CircleDollarSign className="text-primary size-4" />
                {budget ? (
                  <span>
                    本月已用 ¥{budget.estimated_cost_cny.toFixed(2)}
                    {budget.monthly_limit_cny !== null && (
                      <span className="text-slate-500">
                        {' '}· 剩余预算 ¥{remaining?.toFixed(2)} / ¥{budget.monthly_limit_cny.toFixed(0)}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-slate-500">{loading ? '正在读取本月预算…' : '暂时无法读取本月预算'}</span>
                )}
              </div>
            }
          />

          {viewerOnly && !guestMode && (
            <div className="mb-5">
              <ReadonlyNotice />
            </div>
          )}
          {guestMode && (
            <Card className="mb-5 border-slate-200">
              <CardContent className="space-y-3 pt-1 text-[13px]">
                <h2 className="text-[17px] font-semibold">公益项目体验环境</h2>
                <p className="text-slate-500">
                  {guestStatus?.ai_enabled
                    ? '当前开放真实采集与智能核验体验。为节约公益项目运营资源，请合理使用体验额度，所有体验操作均不会影响正式百科数据。'
                    : '当前开放真实采集体验，可查看来源原文，AI 核验暂未开放。为节约公益项目运营资源，请合理使用体验额度，所有体验操作均不会影响正式百科数据。'}
                </p>
                {guestStatus && !guestPollError && (
                  <>
                    <p>剩余体验次数 <strong>{guestStatus.remaining}/{guestStatus.limit}</strong></p>
                    <progress aria-label="剩余体验次数" className="h-2 w-full appearance-none overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-[#1E3A5F] [&::-moz-progress-bar]:bg-[#1E3A5F]"
                      value={guestStatus.remaining} max={guestStatus.limit} />
                  </>
                )}
                <p role="status" className="text-slate-500">
                  {guestPollError || (guestStatus?.blocker &&
                    (guestStatus.blocker !== 'demo_collection_busy' || !guestRunning) && guestMessage(guestStatus.blocker)) ||
                    guestError || (!guestStatus && '正在读取体验额度…')}
                </p>
              </CardContent>
            </Card>
          )}
          {!guestMode && (error || loadError || pollError) && (
            <div className="bg-[var(--pw-danger)] text-destructive mb-5 rounded-xl px-4 py-3 text-[13px]">
              {loadError || pollError || error}
              {loadError && (
                <Button variant="outline" className="ml-3" onClick={() => setLoadAttempt((value) => value + 1)}>
                  立即重试
                </Button>
              )}
            </div>
          )}

          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="border-slate-200 shadow-sm transition-shadow hover:border-slate-300 hover:shadow-md">
              <CardContent className="flex h-full flex-col gap-3 pt-1">
                <span className="flex size-11 items-center justify-center rounded-lg bg-[#F1F5F9] text-[#1E3A5F]">
                  <Newspaper className="size-5" />
                </span>
                <h2 className="text-[17px] font-bold text-[#0F172A]">查找最新熊猫消息</h2>
                <p className="text-slate-600 flex-1 text-[13px] leading-relaxed">
                  {guestMode ? '检索近期公开动态并展示原文摘录。' : '搜索近期公开报道，自动抽取事实进待办。'}
                </p>
                <Button
                  size="lg"
                  className="w-full font-semibold"
                  disabled={presetDisabled}
                  onClick={startLatestNews}
                >
                  {starting === 'latest' || guestStarting === 'latest' ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Sparkles />
                  )}
                  一键查找最新消息
                </Button>
              </CardContent>
            </Card>

            <Card className="border-slate-200 shadow-sm transition-shadow hover:border-slate-300 hover:shadow-md">
              <CardContent className="flex h-full flex-col gap-3 pt-1">
                <span className="flex size-11 items-center justify-center rounded-lg bg-[#F1F5F9] text-[#0F172A]">
                  <Search className="size-5" />
                </span>
                <h2 className="text-[17px] font-bold text-[#0F172A]">查找指定熊猫信息</h2>
                <p className="text-slate-600 text-[13px] leading-relaxed">
                  按名字或谱系号定向检索官方动态。
                </p>
                <form className="mt-auto space-y-2" onSubmit={startPanda}>
                  <Input
                    value={pandaQuery}
                    onChange={(event) => setPandaQuery(event.target.value)}
                    placeholder="例如：和花，或谱系号 1237"
                    aria-label="熊猫名字或谱系号"
                    disabled={!canTrigger}
                  />
                  <Button
                    type="submit"
                    size="lg"
                    className="w-full font-semibold"
                    disabled={startDisabled}
                  >
                    {starting === 'panda' ? <Loader2 className="animate-spin" /> : <Search />}
                    开始查找这只熊猫
                  </Button>
                </form>
              </CardContent>
            </Card>

            <Card className="border-slate-200 shadow-sm transition-shadow hover:border-slate-300 hover:shadow-md">
              <CardContent className="flex h-full flex-col gap-3 pt-1">
                <span className="flex size-11 items-center justify-center rounded-lg bg-[#F1F5F9] text-[#1E3A5F]">
                  <Globe2 className="size-5" />
                </span>
                <h2 className="text-[17px] font-bold text-[#0F172A]">{guestMode ? '巡检官方来源' : '从 7 家 A 类官方权威源采集'}</h2>
                <p className="text-slate-600 flex-1 text-[13px] leading-relaxed">
                  仅抓取已确认官方站点，证据权重最高。
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {(officialSites.length ? officialSites : []).slice(0, 4).map((site) => (
                    <Badge key={site.id} variant="outline" className="border-slate-200 bg-[#F1F5F9] text-[#1E3A5F] text-[11.5px] font-medium">
                      {site.name}
                    </Badge>
                  ))}
                  {officialSites.length > 4 && (
                    <Badge variant="muted" className="text-[11.5px]">
                      +{officialSites.length - 4} 家
                    </Badge>
                  )}
                  {!officialSites.length && <Badge variant="muted">7 家官方来源</Badge>}
                </div>
                <Button
                  size="lg"
                  className="w-full font-semibold"
                  disabled={presetDisabled}
                  onClick={startOfficialSources}
                >
                  {starting === 'official' || guestStarting === 'official' ? <Loader2 className="animate-spin" /> : <Globe2 />}
                  一键巡检官方来源
                </Button>
              </CardContent>
            </Card>
          </div>

          <Card className="mt-5 border-slate-200 shadow-sm">
            <CardContent className="pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-[15px] font-semibold text-[#0F172A]">本次采集进度</h2>
                  <p className="text-slate-500 text-[12.5px]" role={guestMode ? 'status' : undefined}>
                    {guestMode ? (guestRun
                      ? `${STATUS_LABELS[guestRun.status]} · 已尝试 ${guestRun.attempts} / 5 次来源请求`
                      : '还没有体验记录') : visibleRun
                      ? `${STATUS_LABELS[visibleRun.status] ?? '状态读取中'} · 启动于 ${formatDateTime(visibleRun.created_at)}`
                      : loading
                        ? '正在读取最近一次采集…'
                        : '还没有采集记录'}
                  </p>
                </div>
                {guestMode && (guestStatus?.runs.length ?? 0) > 1 && (
                  <select aria-label="我的采集记录" className="rounded-md border border-slate-200 bg-card px-2 py-1 text-[12.5px]"
                    value={guestRunId ?? ''} onChange={(event) => setGuestRunId(Number(event.target.value) || undefined)}>
                    <option value="">最近一次采集</option>
                    {guestStatus?.runs.slice(1).map((item) => (
                      <option value={item.id} key={item.id}>
                        {formatDateTime(item.created_at)} · {item.preset === 'latest' ? '最新消息' : '官方巡检'}
                      </option>
                    ))}
                  </select>
                )}
                {!guestMode && run?.status === 'stopping' && (
                  <Badge variant="amber" className="gap-1">
                    <Loader2 className="size-3 animate-spin" /> 正在停止
                  </Badge>
                )}
                {(guestRunning || (!guestMode && (run?.status === 'queued' || run?.status === 'running'))) && (
                  <Badge variant="amber" className="gap-1">
                    <Loader2 className="size-3 animate-spin" /> 正在工作
                  </Badge>
                )}
                {visibleRun?.status === 'completed' && (
                  <Badge variant="secondary" className="gap-1">
                    <CheckCircle2 className="size-3 text-primary" /> 已完成
                  </Badge>
                )}
                {visibleRun?.status === 'stopped' && (
                  <Badge variant="muted" className="gap-1">
                    <Square className="size-3" /> 已停止
                  </Badge>
                )}
                {visibleRun?.status === 'failed' && (
                  <Badge variant="danger" className="gap-1">
                    未完成
                  </Badge>
                )}
              </div>
              {guestMode ? (
                <div className="mt-4 space-y-3 text-[13px]">
                  {guestRun?.error && <p className="text-destructive">{guestMessage(guestRun.error)}</p>}
                  {guestRun?.pages.map((page, index) => (
                    <div className="rounded-xl bg-muted/60 px-3 py-2" key={`${page.url}-${index}`}>
                      <a className="font-medium text-primary break-words" href={page.url} target="_blank" rel="noreferrer">
                        {page.title || page.url}
                      </a>
                      {page.published_on && <p className="text-slate-500">{page.published_on}</p>}
                      <p>{page.excerpt}</p>
                    </div>
                  ))}
                </div>
              ) : <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {stageItems.map((item, index) => (
                  <div key={item.label} className="bg-muted/60 rounded-xl px-3.5 py-3">
                    <p className="text-slate-500 flex items-center gap-1.5 text-[11.5px]">
                      <span className="bg-[#1E3A5F] flex size-4 items-center justify-center rounded-full text-[11px] text-white">
                        {index + 1}
                      </span>
                      {item.label}
                    </p>
                    <p className="text-primary mt-1 font-mono text-[20px] font-bold tabular-nums">
                      {visibleRun ? item.value : '—'}
                    </p>
                  </div>
                ))}
              </div>}
              {visibleRun && isFinishedStatus(visibleRun.status) && (
                <div className="mt-4 flex flex-wrap items-center gap-3 text-[12.5px]">
                  {(counts?.conflicts ?? 0) + (counts?.needs_verification ?? 0) > 0 && (
                    <a href="#/admin/review" className="text-primary inline-flex items-center gap-1 font-medium">
                      去确认新发现 <ArrowRight className="size-3.5" />
                    </a>
                  )}
                  {(counts?.publish_queued ?? 0) + (counts?.auto_updated ?? 0) > 0 && (
                    <a href="#/admin/publish" className="text-primary inline-flex items-center gap-1 font-medium">
                      查看可发布更新 <ArrowRight className="size-3.5" />
                    </a>
                  )}
                  <span className="text-slate-500">
                    本次共读取 {counts?.fetched ?? 0} 篇原文，失败 {counts?.fetch_failed ?? 0} 篇。
                  </span>
                </div>
              )}
              {visibleRun?.status === 'stopped' && (
                <p role="status" className="text-slate-500 mt-3 text-[12.5px]">
                  已按请求停止采集。已读取的原文、已抽取的事实和已产生的费用均已保留，可随时进入审核或发布。
                </p>
              )}
              {visibleRun?.status === 'failed' && (
                <p role="status" className="text-destructive mt-3 text-[12.5px]">
                  {visibleRun.error === 'page_fetch_timeout'
                    ? '来源网页响应超时。请稍后重试，或缩小采集范围。'
                    : '本次采集提前结束。请检查来源和服务配置，或打开运营中心查看运行记录。'}
                </p>
              )}
            </CardContent>
          </Card>

          <Card className="mt-5 border-slate-200 shadow-sm">
            <CardContent className="pt-1">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-2 text-left"
                  onClick={() => setLogOpen((previous) => !previous)}
                  aria-expanded={logOpen}
                >
                  <span className="bg-secondary text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                    <ScrollText className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[14px] font-semibold">
                      实时工作日志
                      <ChevronDown className={'size-4 transition-transform ' + (logOpen ? 'rotate-180' : '')} />
                    </span>
                    <span className="text-slate-500 mt-0.5 block truncate text-[12px]">
                      {guestMode ? guestRun?.events.at(-1)?.message ?? '暂无体验日志' : latestEvent
                        ? `${formatClock(latestEvent.created_at)} ${EVENT_ACTOR_LABELS[latestEvent.actor] ?? latestEvent.actor} · ${latestEvent.message}`
                        : running
                          ? '等待第一条工作记录…'
                          : '本次任务暂无工作记录'}
                    </span>
                  </span>
                </button>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {!guestMode && <span className="text-slate-500 text-[12px]">
                    本次任务费用 <span className="text-foreground font-mono font-semibold">{costLabel}</span>
                  </span>}
                  {canStop && (
                    <Button variant="destructive" size="sm" onClick={stopRun} disabled={stopping}>
                      {stopping ? <Loader2 className="animate-spin" /> : <Square />}
                      {stopping ? '正在停止…' : '停止采集'}
                    </Button>
                  )}
                  {!guestMode && (run?.status === 'stopping' || stopping) && (
                    <Badge variant="amber" className="gap-1">
                      <Loader2 className="size-3 animate-spin" /> 已请求停止
                    </Badge>
                  )}
                </div>
              </div>
              {logOpen && (
                <div
                  ref={logViewport}
                  onScroll={onLogScroll}
                  className="bg-muted/40 mt-3 max-h-[280px] overflow-y-auto rounded-xl border border-slate-200 px-3 py-2"
                  role="log"
                  aria-live="polite"
                >
                  {guestMode ? (
                    <ul className="space-y-1.5 text-[12.5px]">
                      {guestRun?.events.map((event) => (
                        <li key={event.id}>{formatClock(event.created_at)} · {event.message}</li>
                      ))}
                    </ul>
                  ) : events.length ? (
                    <ol className="space-y-1.5">
                      {events.map((event) => (
                        <li key={event.id ?? event.seq} className="flex items-start gap-2 text-[12.5px] leading-relaxed">
                          <span className="text-slate-500 shrink-0 font-mono text-[11.5px]">
                            {formatClock(event.created_at)}
                          </span>
                          <Badge variant={EVENT_ACTOR_STYLES[event.actor] ?? 'outline'} className="shrink-0 text-[11.5px]">
                            {EVENT_ACTOR_LABELS[event.actor] ?? event.actor}
                          </Badge>
                          <span className="min-w-0 break-words">{event.message}</span>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-slate-500 py-3 text-center text-[12px]">暂无工作记录。</p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="mt-5 border-slate-200 shadow-sm">
            <CardContent className="pt-1">
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 text-left"
                onClick={() => setAdvancedOpen((previous) => !previous)}
                aria-expanded={advancedOpen}
              >
                <span className="flex items-center gap-2 text-[15px] font-bold">
                  <Settings2 className="size-4 text-[#1E3A5F]" /> 更多采集参数
                </span>
                <span className="rounded-full bg-muted px-3 py-1 text-[12.5px] font-semibold text-foreground">
                  {advancedOpen ? '收起' : '展开'}
                </span>
              </button>

              {advancedOpen && (
                <>
                  {guestMode && (
                    <p className="mt-4 rounded-lg border border-slate-200 bg-muted/50 px-3 py-2 text-[12.5px] text-slate-500">
                      游客体验固定为：仅已确认的官方来源、单次最多 5 次来源请求。下方参数仅供查看，已锁定；登录工作人员账号后可调整。
                    </p>
                  )}
                <div
                  className={
                    'mt-4 grid gap-4 border-t border-slate-200 pt-4 md:grid-cols-2' +
                    (guestMode ? ' pointer-events-none select-none opacity-55' : '')
                  }
                  aria-disabled={guestMode || undefined}
                >
                  <div className="md:col-span-2">
                    <p className="text-[13px] font-bold">停止策略</p>
                    <div className="mt-2 grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="停止策略">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={stopStrategy === 'adaptive'}
                        onClick={() => setStopStrategy('adaptive')}
                        className={
                          'rounded-xl p-4 text-left transition-all ' +
                          (stopStrategy === 'adaptive'
                            ? 'border-2 border-[#1E3A5F] bg-[#F8FAFC] shadow-xs'
                            : 'border border-slate-200 bg-white hover:bg-muted/40')
                        }
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="flex flex-wrap items-center gap-2 text-[14px] font-bold text-foreground">
                            <Sparkles className="size-4 text-[#1E3A5F]" aria-hidden="true" />
                            证据充分自适应停止
                            <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 text-[11.5px] font-bold text-[#B45309]">
                              推荐
                            </span>
                          </span>
                          {stopStrategy === 'adaptive' && (
                            <span className="rounded-full bg-[#1E3A5F] px-2 py-0.5 text-[11.5px] font-bold text-white">
                              ✓ 已选
                            </span>
                          )}
                        </span>
                        <span className="text-slate-600 mt-1.5 block text-[12.5px]">
                          AI 自动深挖取证，证据足够或达上限即停。
                        </span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={stopStrategy === 'fixed'}
                        onClick={() => setStopStrategy('fixed')}
                        className={
                          'rounded-xl p-4 text-left transition-all ' +
                          (stopStrategy === 'fixed'
                            ? 'border-2 border-[#1E3A5F] bg-[#F1F5F9] shadow-xs'
                            : 'border border-slate-200 bg-white hover:bg-muted/40')
                        }
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="flex flex-wrap items-center gap-2 text-[14px] font-bold text-foreground">
                            <Settings2 className="size-4 text-[#1E3A5F]" aria-hidden="true" />
                            按固定页数上限停止
                          </span>
                          {stopStrategy === 'fixed' && (
                            <span className="rounded-full bg-[#1E3A5F] px-2 py-0.5 text-[11.5px] font-bold text-white">
                              ✓ 已选
                            </span>
                          )}
                        </span>
                        <span className="text-slate-600 mt-1.5 block text-[12.5px]">
                          严格按下方页数与预算封顶运行，适合控费巡检。
                        </span>
                      </button>
                    </div>
                  </div>
                  <label className="space-y-1.5 text-[12.5px] font-semibold">
                    采集方式
                    <Select value={mode} onValueChange={(value) => setMode(value as ResearchMode)}>
                      <SelectTrigger aria-label="采集方式">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(MODE_LABELS) as ResearchMode[]).map((item) => (
                          <SelectItem key={item} value={item}>
                            {MODE_LABELS[item]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="space-y-1.5 text-[12.5px] font-semibold">
                    搜索关键词
                    <Input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="例如：大熊猫 最新动态"
                      disabled={mode === 'site_crawl'}
                    />
                  </label>
                  <label
                    className={
                      'space-y-1.5 text-[12.5px] font-semibold transition-colors ' +
                      (stopStrategy === 'fixed'
                        ? 'rounded-xl bg-[#F1F5F9] p-3 ring-2 ring-[#1E3A5F]/60'
                        : '')
                    }
                  >
                    本次网页上限（1–1000）
                    <Input
                      type="number"
                      min={1}
                      max={1000}
                      value={maxPages}
                      onChange={(event) => setMaxPages(Number(event.target.value))}
                    />
                  </label>
                  <label
                    className={
                      'space-y-1.5 text-[12.5px] font-semibold transition-colors ' +
                      (stopStrategy === 'fixed'
                        ? 'rounded-xl bg-[#F1F5F9] p-3 ring-2 ring-[#1E3A5F]/60'
                        : '')
                    }
                  >
                    补充检索预算（页，0–100）
                    <Input
                      type="number"
                      min={0}
                      max={100}
                      value={poolPages}
                      onChange={(event) => setPoolPages(Number(event.target.value))}
                    />
                  </label>
                  <div className="md:col-span-2 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[13px] font-bold">关注网站白名单</p>
                      <div className="flex flex-wrap gap-1.5">
                        {[
                          { key: 'all', label: '全选白名单', onClick: selectAllSites },
                          { key: 'a', label: '仅选 A 类官网', onClick: selectOnlyOfficial },
                          { key: 'b', label: '仅选 B 类补充', onClick: selectOnlySupplemental },
                        ].map((action) => (
                          <button
                            key={action.key}
                            type="button"
                            onClick={action.onClick}
                            disabled={!canTrigger || mode === 'keyword_search'}
                            className="rounded-full border border-slate-200 bg-white px-3 py-1 text-[12px] font-semibold text-[#0F172A] transition-colors hover:bg-muted disabled:opacity-50"
                          >
                            {action.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {officialSites.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[12px] font-semibold text-[#1E3A5F]">
                          A 类 · 官方权威来源（{officialSites.length}）
                        </p>
                        <div className="flex flex-wrap gap-2">{officialSites.map(renderSitePill)}</div>
                      </div>
                    )}
                    {supplementalSites.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[12px] font-semibold text-[#B45309]">
                          B 类 · 媒体与民间补充来源（{supplementalSites.length}）
                        </p>
                        <div className="flex flex-wrap gap-2">{supplementalSites.map(renderSitePill)}</div>
                      </div>
                    )}
                    {!whitelistSites.length && (
                      <p className="text-[12px] text-slate-500">暂未配置关注网站白名单。</p>
                    )}
                  </div>
                  <div className="md:col-span-2">
                    <Button
                      size="lg"
                      className="font-semibold"
                      disabled={startDisabled}
                      onClick={startAdvanced}
                    >
                      {starting === 'advanced' ? <Loader2 className="animate-spin" /> : <Search />}
                      按以上参数开始采集
                    </Button>
                  </div>
                </div>
                </>
              )}
            </CardContent>
          </Card>

          {loading && <Skeleton className="mt-5 h-4 w-60" />}
        </>
      )}
    </AdminShell>
  );
}
