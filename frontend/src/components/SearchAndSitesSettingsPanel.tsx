import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { workbenchRepository } from '../services';
import { researchApi } from '../services/researchApi';
import {
  canManageAdminSettings,
  canModifySourceWhitelist,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  CandidateSite,
  CrawlFallbackProvider,
  CrawlServiceSettings,
  NavigateOptions,
  SearchProviderId,
  SearchProviderMeta,
  SearchSettingsResponse,
  SearchTestResponse,
  WatchedSite,
  WatchedSiteInput,
  WatchedSiteTrustTier,
  WorkbenchRoute,
} from '../types/verification';

interface SearchAndSitesSettingsPanelProps {
  onNavigate?: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const DEFAULT_PROVIDERS: SearchProviderMeta[] = [
  {
    id: 'builtin_public',
    name: '内置公开网页搜索（免 Key）',
    requires_key: false,
    default_endpoint: 'https://www.bing.com/search?format=rss',
  },
  {
    id: 'deepseek_search',
    name: 'DeepSeek 搜索',
    requires_key: false,
    default_endpoint: 'https://api.deepseek.com/chat/completions',
  },
  {
    id: 'bocha',
    name: '博查 Bocha AI Search',
    requires_key: true,
    default_endpoint: 'https://api.bochaai.com/v1/web-search',
  },
  {
    id: 'tavily',
    name: 'Tavily Search',
    requires_key: true,
    default_endpoint: 'https://api.tavily.com/search',
  },
  {
    id: 'serper',
    name: 'Serper (Google Search)',
    requires_key: true,
    default_endpoint: 'https://google.serper.dev/search',
  },
  {
    id: 'custom_http',
    name: '自定义搜索 HTTP API',
    requires_key: true,
    default_endpoint: '',
  },
];

const SEARCH_PROVIDER_DISPLAY: Record<SearchProviderId, string> = {
  builtin_public: '内置公开网页搜索（免 Key）',
  deepseek_search: 'DeepSeek 搜索',
  bocha: '博查 Bocha AI Search',
  tavily: 'Tavily Search',
  serper: 'Serper (Google Search)',
  custom_http: '自定义搜索 HTTP API',
};

const TRUST_TIER_LABELS: Record<WatchedSiteTrustTier, string> = {
  A_official: 'A 类 · 官方权威',
  B_media: 'B 类 · 媒体/民间补充',
  C_community: 'B 类 · 媒体/民间补充',
};

const TIER_OPTIONS: Array<{ value: WatchedSiteTrustTier; label: string }> = [
  { value: 'A_official', label: 'A 类 · 官方权威' },
  { value: 'B_media', label: 'B 类 · 媒体补充' },
  { value: 'C_community', label: 'B 类 · 民间补充（非官方一手）' },
];

type TierFilter = 'all' | 'A' | 'B';

const inputClass =
  'block w-full h-9 rounded-[4px] border border-[var(--border-hairline)] bg-white px-3 text-[13px] text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none disabled:bg-[var(--surface-subtle)]';

function createEmptySiteForm(): WatchedSiteInput {
  return {
    name: '',
    base_url: 'https://',
    trust_tier: 'A_official',
    priority: 100,
    crawl_enabled: true,
    notes: '',
  };
}

export const SearchAndSitesSettingsPanel: React.FC<SearchAndSitesSettingsPanelProps> = ({
  onNavigate,
}) => {
  const session = useSessionStore();
  const isAdmin = canManageAdminSettings(session.auth.user);
  const canEditSites = canModifySourceWhitelist(session.auth.user);
  const viewerOnly = isViewerRole(session.auth.user);

  // Search Engine Settings State
  const [searchSettings, setSearchSettings] = useState<SearchSettingsResponse | null>(null);
  const [provider, setProvider] = useState<SearchProviderId>('builtin_public');
  const [endpoint, setEndpoint] = useState<string>('https://www.bing.com/search?format=rss');
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [timeoutSeconds, setTimeoutSeconds] = useState<number>(12);
  const [searchPending, setSearchPending] = useState<'test' | 'save' | null>(null);
  const [searchTestResult, setSearchTestResult] = useState<SearchTestResponse | null>(null);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Crawl Service Fallback Settings (Playwright / Firecrawl)
  const [crawlSettings, setCrawlSettings] = useState<CrawlServiceSettings | null>(null);
  const [crawlProvider, setCrawlProvider] = useState<CrawlFallbackProvider>('local_playwright');
  const [firecrawlKeyInput, setFirecrawlKeyInput] = useState<string>('');
  const [crawlPending, setCrawlPending] = useState<'save' | 'clear' | 'provider' | null>(null);
  const [crawlNotice, setCrawlNotice] = useState<string | null>(null);
  const [crawlError, setCrawlError] = useState<string | null>(null);

  // Watched Sites CRUD State
  const [sites, setSites] = useState<WatchedSite[]>([]);
  const [sitesLoading, setSitesLoading] = useState(false);
  const [siteError, setSiteError] = useState<string | null>(null);
  const [siteNotice, setSiteNotice] = useState<string | null>(null);
  const [siteModalOpen, setSiteModalOpen] = useState(false);
  const [editingSiteId, setEditingSiteId] = useState<string | null>(null);
  const [siteForm, setSiteForm] = useState<WatchedSiteInput>(() => createEmptySiteForm());
  const [savingSite, setSavingSite] = useState(false);

  // Candidate Sites Discovery State
  const [candidateSites, setCandidateSites] = useState<CandidateSite[]>([]);
  const [candidateQuery, setCandidateQuery] = useState('');
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [discoveringCandidates, setDiscoveringCandidates] = useState(false);
  const [candidateActionId, setCandidateActionId] = useState<string | null>(null);
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const [candidateNotice, setCandidateNotice] = useState<string | null>(null);
  const [candidateTierMap, setCandidateTierMap] = useState<Record<string, WatchedSiteTrustTier>>({});
  const [tierFilter, setTierFilter] = useState<TierFilter>('all');

  const officialCount = useMemo(
    () => sites.filter((site) => site.trust_tier === 'A_official').length,
    [sites],
  );
  const supplementaryCount = useMemo(
    () => sites.filter((site) => site.trust_tier !== 'A_official').length,
    [sites],
  );
  const visibleSites = useMemo(
    () =>
      sites.filter(
        (site) =>
          tierFilter === 'all' ||
          (tierFilter === 'A' ? site.trust_tier === 'A_official' : site.trust_tier !== 'A_official'),
      ),
    [sites, tierFilter],
  );
  const visibleOfficial = visibleSites.filter((site) => site.trust_tier === 'A_official');
  const visibleSupplementary = visibleSites.filter((site) => site.trust_tier !== 'A_official');

  const loadSearchSettings = useCallback(async () => {
    if (!session.auth.user || !isAdmin) {
      setSearchSettings(null);
      return;
    }
    setSearchError(null);
    try {
      const data = await researchApi.getSearchSettings();
      setSearchSettings(data);
      setProvider(data.saved.provider);
      setEndpoint(data.saved.endpoint);
      setTimeoutSeconds(data.saved.timeout_seconds);
      setApiKeyInput('');
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : '读取搜索引擎配置失败。');
    }
  }, [session.auth.user, isAdmin]);

  const loadCrawlSettings = useCallback(async () => {
    if (!session.auth.user || !isAdmin) {
      setCrawlSettings(null);
      return;
    }
    setCrawlError(null);
    try {
      const data = await researchApi.getCrawlServiceSettings();
      setCrawlSettings(data);
      setCrawlProvider(
        data.provider ?? (data.has_firecrawl_key ? 'firecrawl' : 'local_playwright'),
      );
    } catch {
      // Keep non-blocking if crawl-service endpoint is not yet deployed.
    }
  }, [session.auth.user, isAdmin]);

  const loadWatchedSites = useCallback(async () => {
    if (!session.auth.user) {
      setSites([]);
      return;
    }
    setSitesLoading(true);
    setSiteError(null);
    try {
      const list = await researchApi.listWatchedSites();
      setSites(list);
    } catch (err) {
      setSiteError(err instanceof Error ? err.message : '读取关注网站白名单失败。');
    } finally {
      setSitesLoading(false);
    }
  }, [session.auth.user]);

  const loadCandidateSites = useCallback(async () => {
    if (!session.auth.user) {
      setCandidateSites([]);
      return;
    }
    setCandidateLoading(true);
    try {
      const list = await researchApi.listCandidateSites('pending');
      setCandidateSites(list);
      setCandidateTierMap((prev) => {
        const next = { ...prev };
        for (const item of list) {
          if (!next[item.id]) {
            next[item.id] = item.suggested_trust_tier ?? 'B_media';
          }
        }
        return next;
      });
    } catch {
      // Keep initial load non-blocking if candidate-site endpoint is unavailable.
    } finally {
      setCandidateLoading(false);
    }
  }, [session.auth.user]);

  useEffect(() => {
    void loadSearchSettings();
    void loadCrawlSettings();
    void loadWatchedSites();
    void loadCandidateSites();
  }, [loadSearchSettings, loadCrawlSettings, loadWatchedSites, loadCandidateSites]);

  const providerList = useMemo(
    () => (searchSettings?.providers?.length ? searchSettings.providers : DEFAULT_PROVIDERS),
    [searchSettings],
  );
  const activeMeta = useMemo(
    () => providerList.find((p) => p.id === provider) ?? providerList[0],
    [providerList, provider],
  );
  const sameSavedProviderHasKey = Boolean(
    searchSettings?.saved.provider === provider && searchSettings.saved.has_key,
  );

  const handleProviderChange = (nextProvider: SearchProviderId) => {
    const meta = providerList.find((p) => p.id === nextProvider);
    setProvider(nextProvider);
    setEndpoint(meta?.default_endpoint ?? '');
    setApiKeyInput('');
    setSearchTestResult(null);
    setSearchError(null);
    setSearchNotice(null);
  };

  const handleTestSearch = async () => {
    if (!isAdmin || searchPending) return;
    setSearchPending('test');
    setSearchError(null);
    setSearchNotice(null);
    setSearchTestResult(null);
    try {
      const res = await researchApi.testSearchConnection({
        provider,
        endpoint: endpoint.trim() || null,
        api_key: apiKeyInput.trim() || null,
        timeout_seconds: timeoutSeconds,
        expected_revision: searchSettings?.saved.revision ?? 0,
      });
      setSearchTestResult(res);
      setSearchNotice(`搜索测试通过（返回 ${res.sample_count} 条结果样例）。`);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : '搜索引擎连通测试失败。');
    } finally {
      setSearchPending(null);
    }
  };

  const handleSaveSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || searchPending) return;
    setSearchPending('save');
    setSearchError(null);
    setSearchNotice(null);
    try {
      const updated = await researchApi.saveSearchSettings({
        provider,
        endpoint: endpoint.trim() || null,
        api_key: apiKeyInput.trim() || null,
        timeout_seconds: timeoutSeconds,
        expected_revision: searchSettings?.saved.revision ?? 0,
      });
      setSearchSettings(updated);
      setProvider(updated.saved.provider);
      setEndpoint(updated.saved.endpoint);
      setTimeoutSeconds(updated.saved.timeout_seconds);
      setApiKeyInput('');
      setSearchNotice('搜索引擎配置已保存。');
      void workbenchRepository.checkHealth();
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : '保存搜索引擎配置失败。');
    } finally {
      setSearchPending(null);
    }
  };

  const handleSwitchCrawlProvider = async (nextProvider: CrawlFallbackProvider) => {
    if (!isAdmin || crawlPending || nextProvider === crawlProvider) return;
    if (nextProvider === 'firecrawl' && !crawlSettings?.has_firecrawl_key) {
      setCrawlError('请先保存 Firecrawl API Key 后再切换到 Firecrawl 云端兜底。');
      setCrawlNotice(null);
      return;
    }
    setCrawlPending('provider');
    setCrawlError(null);
    setCrawlNotice(null);
    try {
      const updated = await researchApi.saveCrawlServiceSettings({
        provider: nextProvider,
        expected_revision: crawlSettings?.revision ?? crawlSettings?.saved?.revision ?? 0,
      });
      setCrawlSettings(updated);
      const resolvedProvider =
        updated.provider ?? (updated.has_firecrawl_key ? 'firecrawl' : 'local_playwright');
      setCrawlProvider(resolvedProvider);
      const modeLabel =
        resolvedProvider === 'firecrawl'
          ? 'Firecrawl 云端兜底'
          : resolvedProvider === 'disabled'
            ? '关闭 JS 兜底（仅快速直连）'
            : '本机免费 Playwright';
      setCrawlNotice(`已切换 JS 兜底模式为：${modeLabel}。`);
    } catch (err) {
      setCrawlError(err instanceof Error ? err.message : '切换 JS 兜底模式失败。');
    } finally {
      setCrawlPending(null);
    }
  };

  const handleSaveFirecrawlKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedKey = firecrawlKeyInput.trim();
    if (!isAdmin || crawlPending) return;
    if (!trimmedKey) {
      setCrawlError('请输入有效的 Firecrawl API Key。');
      setCrawlNotice(null);
      return;
    }
    setCrawlPending('save');
    setCrawlError(null);
    setCrawlNotice(null);
    try {
      const updated = await researchApi.saveCrawlServiceSettings({
        firecrawl_api_key: trimmedKey,
        expected_revision: crawlSettings?.revision ?? crawlSettings?.saved?.revision ?? 0,
      });
      setCrawlSettings(updated);
      setCrawlProvider(
        updated.provider ?? (updated.has_firecrawl_key ? 'firecrawl' : 'local_playwright'),
      );
      setFirecrawlKeyInput('');
      setCrawlNotice('Firecrawl API Key 已保存。');
    } catch (err) {
      setCrawlError(err instanceof Error ? err.message : '保存 Firecrawl API Key 失败。');
    } finally {
      setCrawlPending(null);
    }
  };

  const handleClearFirecrawlKey = async () => {
    if (!isAdmin || crawlPending) return;
    setCrawlPending('clear');
    setCrawlError(null);
    setCrawlNotice(null);
    try {
      const updated = await researchApi.saveCrawlServiceSettings({
        firecrawl_api_key: null,
        clear_firecrawl_key: true,
        expected_revision: crawlSettings?.revision ?? crawlSettings?.saved?.revision ?? 0,
      });
      setCrawlSettings(updated);
      setCrawlProvider(
        updated.provider ?? (updated.has_firecrawl_key ? 'firecrawl' : 'local_playwright'),
      );
      setFirecrawlKeyInput('');
      setCrawlNotice('已清除 Firecrawl Key，将自动使用本机免费 Playwright 浏览器兜底渲染 JS 官网。');
    } catch (err) {
      setCrawlError(err instanceof Error ? err.message : '清除 Firecrawl API Key 失败。');
    } finally {
      setCrawlPending(null);
    }
  };

  const openCreateSite = () => {
    if (!canEditSites) return;
    setEditingSiteId(null);
    setSiteForm(createEmptySiteForm());
    setSiteError(null);
    setSiteModalOpen(true);
  };

  const openEditSite = (site: WatchedSite) => {
    if (!canEditSites) return;
    setEditingSiteId(site.id);
    setSiteForm({
      name: site.name,
      base_url: site.base_url,
      trust_tier: site.trust_tier,
      priority: site.priority,
      crawl_enabled: site.crawl_enabled,
      notes: site.notes,
    });
    setSiteError(null);
    setSiteModalOpen(true);
  };

  const handleToggleCrawl = async (site: WatchedSite) => {
    if (!canEditSites) return;
    setSiteError(null);
    setSiteNotice(null);
    try {
      const updated = await researchApi.updateWatchedSite(site.id, {
        crawl_enabled: !site.crawl_enabled,
      });
      setSites((prev) => prev.map((s) => (s.id === site.id ? updated : s)));
    } catch (err) {
      setSiteError(err instanceof Error ? err.message : '切换关注网站巡检状态失败。');
    }
  };

  const handleSaveSite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditSites || savingSite) return;
    if (!siteForm.name.trim() || !siteForm.base_url.trim()) {
      setSiteError('请填写网站名称与完整公网网址。');
      return;
    }
    setSavingSite(true);
    setSiteError(null);
    setSiteNotice(null);
    try {
      if (editingSiteId) {
        const updated = await researchApi.updateWatchedSite(editingSiteId, {
          ...siteForm,
          name: siteForm.name.trim(),
          base_url: siteForm.base_url.trim(),
          notes: (siteForm.notes ?? '').trim(),
        });
        setSites((prev) => prev.map((s) => (s.id === editingSiteId ? updated : s)));
        setSiteNotice(`已更新关注网站「${updated.name}」。`);
      } else {
        const created = await researchApi.createWatchedSite({
          ...siteForm,
          name: siteForm.name.trim(),
          base_url: siteForm.base_url.trim(),
          notes: (siteForm.notes ?? '').trim(),
        });
        setSites((prev) => [...prev, created]);
        setSiteNotice(`已新增关注网站「${created.name}」。`);
      }
      setSiteModalOpen(false);
    } catch (err) {
      setSiteError(err instanceof Error ? err.message : '保存关注网站失败。');
    } finally {
      setSavingSite(false);
    }
  };

  const handleDeleteSite = async (site: WatchedSite) => {
    if (!canEditSites) return;
    setSiteError(null);
    setSiteNotice(null);
    try {
      await researchApi.deleteWatchedSite(site.id);
      setSites((prev) => prev.filter((s) => s.id !== site.id));
      setSiteNotice(`已移除关注网站「${site.name}」。`);
    } catch (err) {
      setSiteError(err instanceof Error ? err.message : '删除关注网站失败。');
    }
  };

  const handleDiscoverCandidates = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditSites || discoveringCandidates) return;
    const q = candidateQuery.trim();
    if (!q) {
      setCandidateError('请输入用于发现候选站点的通用关键词。');
      return;
    }
    setDiscoveringCandidates(true);
    setCandidateError(null);
    setCandidateNotice(null);
    try {
      const found = await researchApi.discoverCandidateSites({ query: q, max_results: 8 });
      const list = Array.isArray(found) ? found : [];
      setCandidateSites((prev) => {
        const existingIds = new Set(list.map((c) => c.id));
        return [...list, ...prev.filter((c) => !existingIds.has(c.id))];
      });
      setCandidateTierMap((prev) => {
        const next = { ...prev };
        for (const item of list) {
          next[item.id] = item.suggested_trust_tier ?? 'B_media';
        }
        return next;
      });
      setCandidateNotice(
        list.length > 0
          ? `已根据关键词「${q}」发现 ${list.length} 个候选网站，请人工分级确认或忽略。`
          : `未发现新的候选网站，请尝试更换关键词。`,
      );
    } catch (err) {
      setCandidateError(err instanceof Error ? err.message : '关键词发现候选站点失败。');
    } finally {
      setDiscoveringCandidates(false);
    }
  };

  const handleConfirmCandidate = async (
    candidate: CandidateSite,
    action: 'confirm' | 'ignore',
  ) => {
    if (!canEditSites || candidateActionId) return;
    const chosenTier = candidateTierMap[candidate.id] ?? candidate.suggested_trust_tier ?? 'B_media';
    setCandidateActionId(candidate.id);
    setCandidateError(null);
    setCandidateNotice(null);
    try {
      await researchApi.confirmCandidateSite(candidate.id, {
        action,
        ...(action === 'confirm' ? { trust_tier: chosenTier, crawl_enabled: true } : {}),
      });
      setCandidateSites((prev) => prev.filter((c) => c.id !== candidate.id));
      if (action === 'confirm') {
        await loadWatchedSites();
        setSiteNotice(
          `已将「${candidate.name}」按 ${TRUST_TIER_LABELS[chosenTier]} 加入关注网站列表。`,
        );
      } else {
        setCandidateNotice(`已忽略候选网站「${candidate.name}」。`);
      }
    } catch (err) {
      setCandidateError(err instanceof Error ? err.message : '处理候选网站失败。');
    } finally {
      setCandidateActionId(null);
    }
  };

  const renderSiteRow = (site: WatchedSite) => (
    <div
      key={site.id}
      data-watched-site={site.id}
      className="py-3.5 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[var(--ink-primary)]">{site.name}</span>
          <span
            className={`px-1.5 py-0.5 rounded-[3px] border text-[11px] font-medium ${
              site.trust_tier === 'A_official'
                ? 'border-[var(--ink-primary)]/30 bg-[var(--ink-primary)]/8 text-[var(--ink-primary)]'
                : 'border-[var(--border-hairline)] text-[var(--ink-secondary)]'
            }`}
          >
            {TRUST_TIER_LABELS[site.trust_tier] ?? site.trust_tier}
          </span>
          <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
            优先级 {site.priority}
          </span>
        </div>
        <a
          href={site.base_url}
          target="_blank"
          rel="noreferrer"
          className="block font-mono-num text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline break-all"
        >
          {site.base_url}
        </a>
        {site.notes && (
          <p className="text-[12px] text-[var(--ink-secondary)]">{site.notes}</p>
        )}
      </div>

      <div className="flex items-center gap-3 shrink-0">
        <button
          type="button"
          disabled={!canEditSites}
          aria-pressed={site.crawl_enabled}
          title={canEditSites ? '切换是否参与网站定向巡检' : '只读账号仅支持查看'}
          onClick={() => void handleToggleCrawl(site)}
          className={`text-[12.5px] font-medium disabled:opacity-45 disabled:cursor-not-allowed ${
            site.crawl_enabled
              ? 'text-[var(--status-update)]'
              : 'text-[var(--ink-secondary)]'
          }`}
        >
          {site.crawl_enabled ? '已启用' : '已停用'}
        </button>
        <button
          type="button"
          disabled={!canEditSites}
          onClick={() => openEditSite(site)}
          className="text-[12.5px] text-[var(--ink-primary)] underline underline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed"
        >
          编辑
        </button>
        <button
          type="button"
          disabled={!canEditSites}
          onClick={() => void handleDeleteSite(site)}
          className="text-[12.5px] text-[var(--status-conflict)] underline underline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed"
        >
          删除
        </button>
      </div>
    </div>
  );

  return (
    <div className="space-y-6 text-[13px]">
      {viewerOnly && (
        <div
          role="status"
          className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
        >
          只读账号仅支持查看搜索引擎状态与关注网站列表；修改配置与增删关注网站操作已锁定。
        </div>
      )}

      {/* Upper Card: Search Engine Settings */}
      <section aria-label="搜索引擎配置" className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
              ① 搜索引擎配置（仅管理员可测试与保存）
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--ink-secondary)]">
              默认提供内置公开网页搜索（免 Key）；也可配置 DeepSeek 搜索、博查 Bocha、Tavily、Serper 或自定义 HTTP API。
            </p>
          </div>
          <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
            当前生效：{SEARCH_PROVIDER_DISPLAY[searchSettings?.active_provider ?? session.health?.searchProvider ?? 'builtin_public']}
          </span>
        </div>

        {!isAdmin ? (
          <div className="p-4 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3">
            <span className="text-[var(--ink-secondary)]">
              {session.auth.user
                ? viewerOnly
                  ? '只读账号仅支持查看当前生效引擎；测试与修改密钥需使用管理员账号。'
                  : '仅管理员可测试连接或修改搜索引擎 Key，可联系管理员或在「AI 模型与密钥」页签解锁管理员账号。'
                : '请先登录管理员账号后查看或修改搜索引擎 API Key 配置。'}
            </span>
            <button
              type="button"
              onClick={() =>
                onNavigate ? onNavigate('settings', { tab: 'ai' }) : sessionStore.openLoginModal()
              }
              className="px-3 py-1.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] shrink-0"
            >
              前往管理员解锁
            </button>
          </div>
        ) : (
          <form onSubmit={handleSaveSearch} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              <label className="block space-y-1">
                <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">搜索引擎</span>
                <select
                  aria-label="搜索引擎"
                  className={inputClass}
                  value={provider}
                  onChange={(e) => handleProviderChange(e.target.value as SearchProviderId)}
                >
                  {providerList.map((item) => (
                    <option key={item.id} value={item.id}>
                      {SEARCH_PROVIDER_DISPLAY[item.id] ?? item.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1 md:col-span-2">
                <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                  接口地址 Endpoint
                </span>
                <input
                  type="text"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="https://..."
                  className={`${inputClass} font-mono-num text-[12px]`}
                />
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 items-end">
              {provider === 'deepseek_search' ? (
                <div className="md:col-span-2 px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12px] text-[var(--ink-secondary)]">
                  将直接复用「AI 模型与密钥」中已保存的 DeepSeek API Key，无需额外配置搜索密钥。
                </div>
              ) : activeMeta?.requires_key ? (
                <label className="block space-y-1 md:col-span-2">
                  <span className="flex items-center justify-between text-[12.5px] font-medium text-[var(--ink-secondary)]">
                    <span>搜索引擎 API Key</span>
                    {sameSavedProviderHasKey && (
                      <span className="text-[11.5px] text-[var(--status-update)]">
                        已保存加密密钥 · 留空复用
                      </span>
                    )}
                  </span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={
                      sameSavedProviderHasKey ? '已安全保存，留空继续复用' : '输入搜索引擎 API Key'
                    }
                    className={inputClass}
                  />
                </label>
              ) : (
                <div className="md:col-span-2 px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12px] text-[var(--ink-secondary)]">
                  当前所选「内置公开网页搜索（免 Key）」无需填写 API Key，开箱可用。
                </div>
              )}

              <label className="block space-y-1">
                <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                  超时时间（秒）
                </span>
                <input
                  type="number"
                  min={5}
                  max={45}
                  value={timeoutSeconds}
                  onChange={(e) => setTimeoutSeconds(Number(e.target.value) || 12)}
                  className={`${inputClass} font-mono-num`}
                />
              </label>
            </div>

            {searchError && (
              <p role="alert" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]">
                {searchError}
              </p>
            )}

            {searchNotice && (
              <div role="status" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-update)] space-y-1">
                <p>{searchNotice}</p>
                {searchTestResult && searchTestResult.sample_titles.length > 0 && (
                  <p className="text-[12px] text-[var(--ink-secondary)]">
                    示例标题：{searchTestResult.sample_titles.join(' / ')}
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={Boolean(searchPending)}
                onClick={() => void handleTestSearch()}
                className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45"
              >
                {searchPending === 'test' ? '正在测试搜索…' : '测试搜索连接'}
              </button>
              <button
                type="submit"
                disabled={Boolean(searchPending)}
                className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45"
              >
                {searchPending === 'save' ? '正在保存…' : '保存搜索配置'}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Crawl Service Fallback Card: Playwright / Firecrawl */}
      <section aria-label="JS 动态官网抓取兜底" className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
              JS 动态官网抓取兜底（Playwright / Firecrawl）
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--ink-secondary)]">
              可选保存 Firecrawl API Key；未配置时自动使用本机免费 Playwright 浏览器兜底渲染 JS 官网。
            </p>
          </div>
          {isAdmin && (
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-[4px] border text-[11.5px] font-medium ${
                crawlProvider === 'firecrawl'
                  ? 'border-[var(--status-update)] bg-[var(--surface-subtle)] text-[var(--status-update)]'
                  : crawlProvider === 'disabled'
                    ? 'border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)]'
                    : 'border-[var(--border-hairline)] bg-white text-[var(--ink-primary)]'
              }`}
            >
              {crawlProvider === 'firecrawl'
                ? '当前生效：Firecrawl 云端兜底'
                : crawlProvider === 'disabled'
                  ? '当前生效：已关闭 JS 兜底（仅快速直连）'
                  : '当前生效：本机免费 Playwright'}
            </span>
          )}
        </div>

        {!isAdmin ? (
          <div className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]">
            仅管理员可配置或清除 Firecrawl API Key；未配置时自动使用本机免费 Playwright 浏览器兜底渲染 JS 官网。
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                JS 兜底模式切换（切换模式不会删除已保存的 Firecrawl Key）
              </div>
              <div className="flex flex-wrap gap-2" role="group" aria-label="JS 兜底模式切换">
                {[
                  {
                    id: 'local_playwright' as CrawlFallbackProvider,
                    label: '本机免费 Playwright',
                    disabled: false,
                  },
                  {
                    id: 'firecrawl' as CrawlFallbackProvider,
                    label: 'Firecrawl 云端兜底（需已保存 Key）',
                    disabled: !crawlSettings?.has_firecrawl_key,
                  },
                  {
                    id: 'disabled' as CrawlFallbackProvider,
                    label: '关闭 JS 兜底（仅快速直连）',
                    disabled: false,
                  },
                ].map((opt) => {
                  const active = crawlProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={Boolean(crawlPending) || opt.disabled}
                      onClick={() => void handleSwitchCrawlProvider(opt.id)}
                      className={`h-8 px-3 rounded-[4px] border text-[12px] font-medium transition-colors whitespace-nowrap disabled:opacity-45 ${
                        active
                          ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                          : 'border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <form onSubmit={handleSaveFirecrawlKey} className="space-y-3">
            <div className="flex flex-wrap items-end gap-2.5">
              <label className="block flex-1 min-w-[240px] space-y-1">
                <span className="flex items-center justify-between text-[12.5px] font-medium text-[var(--ink-secondary)]">
                  <span>Firecrawl API Key（可选）</span>
                  {crawlSettings?.has_firecrawl_key && (
                    <span className="text-[11.5px] text-[var(--status-update)]">
                      已保存加密密钥
                    </span>
                  )}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={firecrawlKeyInput}
                  onChange={(e) => setFirecrawlKeyInput(e.target.value)}
                  placeholder={
                    crawlSettings?.has_firecrawl_key
                      ? '已保存密钥，输入新 Key 可覆盖'
                      : '留空则使用本机免费 Playwright；可选填 fc-...'
                  }
                  className={inputClass}
                />
              </label>

              <button
                type="submit"
                disabled={Boolean(crawlPending) || !firecrawlKeyInput.trim()}
                className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 whitespace-nowrap"
              >
                {crawlPending === 'save' ? '保存中…' : '保存 Key'}
              </button>

              {crawlSettings?.has_firecrawl_key && (
                <button
                  type="button"
                  disabled={Boolean(crawlPending)}
                  onClick={() => void handleClearFirecrawlKey()}
                  className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 whitespace-nowrap"
                >
                  {crawlPending === 'clear' ? '清除中…' : '清除 Key'}
                </button>
              )}
            </div>

            {crawlError && (
              <p role="alert" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]">
                {crawlError}
              </p>
            )}

            {crawlNotice && (
              <p role="status" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-update)]">
                {crawlNotice}
              </p>
            )}
          </form>
          </div>
        )}
      </section>

      {/* Lower Card: Watched Sites CRUD */}
      <section aria-label="可信来源白名单" className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
              ② 可信来源 A/B 白名单 ({sites.length})
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--ink-secondary)]">
              A 类官方权威来源在采集排序与审核证据中优先展示；B 类媒体与民间来源只作补充线索，不替代官方一手证据。
            </p>
          </div>

          <button
            type="button"
            disabled={!canEditSites}
            title={canEditSites ? '新增可信来源到白名单' : '只读账号仅支持查看'}
            onClick={openCreateSite}
            className="h-9 px-3.5 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            + 新增可信来源
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="可信来源 A/B 筛选">
          {[
            { key: 'all' as TierFilter, label: `全部 (${sites.length})` },
            { key: 'A' as TierFilter, label: `A 类官方权威 (${officialCount})` },
            { key: 'B' as TierFilter, label: `B 类媒体与民间 (${supplementaryCount})` },
          ].map((option) => (
            <button
              key={option.key}
              type="button"
              aria-pressed={tierFilter === option.key}
              onClick={() => setTierFilter(option.key)}
              className={`h-8 px-3 rounded-full border text-[12px] font-medium transition-colors ${
                tierFilter === option.key
                  ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                  : 'border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>

        {siteError && (
          <p role="alert" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]">
            {siteError}
          </p>
        )}

        {siteNotice && (
          <p role="status" className="px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-update)]">
            {siteNotice}
          </p>
        )}

        {/* Lightweight Collapsible Candidate Site Discovery */}
        {session.auth.user && (
          <details className="border border-[var(--border-hairline)] rounded-[5px] px-3.5 py-2.5 bg-[var(--surface-subtle)]/50">
            <summary className="cursor-pointer text-[13px] font-medium text-[var(--ink-primary)] flex items-center justify-between gap-2">
              <span>
                关键词发现新候选站点
                {candidateSites.length > 0 ? `（待确认 ${candidateSites.length}）` : ''}
              </span>
              <span className="text-[11.5px] font-normal text-[var(--ink-secondary)]">
                搜出后由人工决定加入白名单或忽略
              </span>
            </summary>

            <div className="mt-3 space-y-3">
              <form onSubmit={handleDiscoverCandidates} className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="候选站点发现关键词"
                  value={candidateQuery}
                  onChange={(e) => setCandidateQuery(e.target.value)}
                  placeholder="输入通用关键词，如：大熊猫基地 官网 / 大熊猫保护研究中心 新闻"
                  disabled={!canEditSites || discoveringCandidates}
                  className={`${inputClass} flex-1 min-w-[220px]`}
                />
                <button
                  type="submit"
                  disabled={!canEditSites || discoveringCandidates || !candidateQuery.trim()}
                  className="h-9 px-3.5 rounded-[4px] border border-[var(--ink-primary)] bg-white text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {discoveringCandidates ? '正在搜索…' : '搜索候选站点'}
                </button>
              </form>

              {candidateError && (
                <p role="alert" className="text-[12px] text-[var(--status-conflict)]">
                  {candidateError}
                </p>
              )}

              {candidateNotice && (
                <p role="status" className="text-[12px] text-[var(--status-update)]">
                  {candidateNotice}
                </p>
              )}

              {candidateLoading ? (
                <p className="text-[12px] text-[var(--ink-secondary)]">正在读取待确认候选站点…</p>
              ) : candidateSites.length > 0 ? (
                <div className="border-t border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                  {candidateSites.map((candidate) => {
                    const selectedTier =
                      candidateTierMap[candidate.id] ?? candidate.suggested_trust_tier ?? 'B_media';
                    const busy = candidateActionId === candidate.id;
                    return (
                      <div
                        key={candidate.id}
                        className="py-2.5 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-0.5 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-[var(--ink-primary)]">
                              {candidate.name || candidate.domain}
                            </span>
                            <span className="font-mono-num text-[11px] text-[var(--ink-secondary)]">
                              {candidate.domain}
                            </span>
                          </div>
                          <a
                            href={candidate.base_url}
                            target="_blank"
                            rel="noreferrer"
                            className="block font-mono-num text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline break-all"
                          >
                            {candidate.base_url}
                          </a>
                          {candidate.snippet && (
                            <p className="text-[11.5px] text-[var(--ink-secondary)] line-clamp-2">
                              {candidate.snippet}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <select
                            aria-label={`选择 ${candidate.name} 的可信分级`}
                            value={selectedTier}
                            disabled={!canEditSites || busy}
                            onChange={(e) =>
                              setCandidateTierMap((prev) => ({
                                ...prev,
                                [candidate.id]: e.target.value as WatchedSiteTrustTier,
                              }))
                            }
                            className="h-8 px-2 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12px] text-[var(--ink-primary)]"
                          >
                            {TIER_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={!canEditSites || busy}
                            onClick={() => void handleConfirmCandidate(candidate, 'confirm')}
                            className="h-8 px-2.5 rounded-[4px] bg-[var(--ink-primary)] text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-45"
                          >
                            {busy ? '处理中…' : '确认加入'}
                          </button>
                          <button
                            type="button"
                            disabled={!canEditSites || busy}
                            onClick={() => void handleConfirmCandidate(candidate, 'ignore')}
                            className="h-8 px-2.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                          >
                            忽略
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[12px] text-[var(--ink-secondary)]">
                  暂无待确认的候选站点，可输入关键词搜出后人工分级加入。
                </p>
              )}
            </div>
          </details>
        )}

        {!session.auth.user ? (
          <div className="p-4 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] flex items-center justify-between gap-3">
            <span className="text-[var(--ink-secondary)]">请先登录工作台账号查看关注网站列表。</span>
            <button
              type="button"
              onClick={() => sessionStore.openLoginModal()}
              className="px-3 py-1.5 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium"
            >
              登录账号
            </button>
          </div>
        ) : sitesLoading ? (
          <p role="status" className="text-[var(--ink-secondary)]">
            正在读取关注网站…
          </p>
        ) : (
          <div className="space-y-4">
            {visibleOfficial.length > 0 && (
              <div>
                <p className="mb-1 flex items-center gap-2 text-[12px] font-semibold text-[var(--ink-primary)]">
                  A 类 · 官方权威来源
                  <span className="font-normal text-[var(--ink-secondary)]">{visibleOfficial.length} 个</span>
                </p>
                <div className="border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                  {visibleOfficial.map(renderSiteRow)}
                </div>
              </div>
            )}
            {visibleSupplementary.length > 0 && (
              <div>
                <p className="mb-1 flex items-center gap-2 text-[12px] font-semibold text-[var(--ink-primary)]">
                  B 类 · 媒体与民间补充来源
                  <span className="font-normal text-[var(--ink-secondary)]">
                    {visibleSupplementary.length} 个 · 仅作补充线索
                  </span>
                </p>
                <div className="border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                  {visibleSupplementary.map(renderSiteRow)}
                </div>
              </div>
            )}
            {visibleSites.length === 0 && (
              <p className="py-6 text-center text-[var(--ink-secondary)]">
                {sites.length === 0 ? '暂无关注网站记录，可点击右上角新增。' : '当前筛选下暂无来源。'}
              </p>
            )}
          </div>
        )}
      </section>

      {/* Watched Site Create / Edit Modal */}
      {siteModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingSiteId ? '编辑可信来源' : '新增可信来源'}
          className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4"
          onClick={() => setSiteModalOpen(false)}
        >
          <form
            onSubmit={handleSaveSite}
            className="w-full max-w-[440px] bg-white border border-[var(--border-hairline)] rounded-[6px] p-5 space-y-3.5 text-[13px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold">
                {editingSiteId ? '编辑可信来源' : '新增可信来源'}
              </h3>
              <button
                type="button"
                onClick={() => setSiteModalOpen(false)}
                className="text-[12px] text-[var(--ink-secondary)]"
              >
                关闭
              </button>
            </div>

            {siteError && (
              <p role="alert" className="text-[12.5px] text-[var(--status-conflict)]">
                {siteError}
              </p>
            )}

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">网站名称 *</span>
              <input
                type="text"
                required
                value={siteForm.name}
                onChange={(e) => setSiteForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="如：大熊猫官方百科专题页"
                className={inputClass}
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">公网网址 URL *</span>
              <input
                type="url"
                required
                value={siteForm.base_url}
                onChange={(e) => setSiteForm((p) => ({ ...p, base_url: e.target.value }))}
                placeholder="https://www.example.org/"
                className={`${inputClass} font-mono-num text-[12px]`}
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">可信等级</span>
                <select
                  value={siteForm.trust_tier}
                  onChange={(e) =>
                    setSiteForm((p) => ({
                      ...p,
                      trust_tier: e.target.value as WatchedSiteTrustTier,
                    }))
                  }
                  className={inputClass}
                >
                  {TIER_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">优先级权重</span>
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={siteForm.priority ?? 100}
                  onChange={(e) =>
                    setSiteForm((p) => ({ ...p, priority: Number(e.target.value) || 100 }))
                  }
                  className={`${inputClass} font-mono-num`}
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">备注说明</span>
              <input
                type="text"
                value={siteForm.notes ?? ''}
                onChange={(e) => setSiteForm((p) => ({ ...p, notes: e.target.value }))}
                placeholder="来源用途或抓取注意事项"
                className={inputClass}
              />
            </label>

            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={siteForm.crawl_enabled ?? true}
                onChange={(e) => setSiteForm((p) => ({ ...p, crawl_enabled: e.target.checked }))}
                className="accent-[var(--ink-primary)]"
              />
              <span>启用站点定向巡检与优先比对</span>
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSiteModalOpen(false)}
                className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] text-[var(--ink-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={savingSite}
                className="h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white font-medium disabled:opacity-45"
              >
                {savingSite ? '正在保存…' : '保存关注网站'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
