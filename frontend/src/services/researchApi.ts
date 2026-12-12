import { getApiBaseUrl } from './config';
import { apiUnavailableMessage } from './coldStart';
import {
  ApiClientError,
  apiRequest,
  extractFilenameFromDisposition,
  parseErrorDetail,
} from './httpWorkbenchRepository';
import { sessionStore } from './sessionStore';
import {
  CandidateSite,
  CandidateSiteStatus,
  ConfirmCandidateSitePayload,
  ConfirmCandidateSiteResponse,
  ConflictRecheckPayload,
  ConflictRecheckResponse,
  CopilotChatPayload,
  CopilotChatResponse,
  CrawlServiceSettings,
  CreateResearchRunPayload,
  DbHealthReport,
  DiscoverCandidateSitesPayload,
  LibraryPanda,
  LibraryPandaInput,
  LibraryPandaVersionRecord,
  OperationsSummary,
  PublishQueueBatchDecisionPayload,
  PublishQueueBatchDecisionResult,
  PublishQueueDecisionPayload,
  PublishQueueItem,
  PublishQueueStatus,
  ResearchConflictRecord,
  ResearchReviewCard,
  ResearchRunDetail,
  ResearchRunSummary,
  ResolveResearchConflictPayload,
  RetriageRunResult,
  RollbackLibraryPandaPayload,
  RollbackLibraryPandaResponse,
  SaveCrawlServiceSettingsPayload,
  SearchSavePayload,
  SearchSettingsResponse,
  SearchTestPayload,
  SearchTestResponse,
  WatchedSite,
  WatchedSiteInput,
} from '../types/research';

export const researchApi = {
  /* ---- V3 Admin & Operations Centre ---- */
  getDbHealth(): Promise<DbHealthReport> {
    return apiRequest<DbHealthReport>('/api/v1/research/db-health');
  },

  getOperationsSummary(): Promise<OperationsSummary> {
    return apiRequest<OperationsSummary>('/api/v1/research/operations-summary');
  },

  /* ---- Search Provider Settings (Admin) ---- */
  getSearchSettings(): Promise<SearchSettingsResponse> {
    return apiRequest<SearchSettingsResponse>('/api/v1/search-service/settings');
  },

  testSearchConnection(payload: SearchTestPayload): Promise<SearchTestResponse> {
    return apiRequest<SearchTestResponse>('/api/v1/search-service/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  saveSearchSettings(payload: SearchSavePayload): Promise<SearchSettingsResponse> {
    return apiRequest<SearchSettingsResponse>('/api/v1/search-service/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /* ---- Crawl Service Fallback Settings (Admin) ---- */
  async getCrawlServiceSettings(): Promise<CrawlServiceSettings> {
    const res = await apiRequest<CrawlServiceSettings>('/api/v1/crawl-service/settings');
    const hasKey = Boolean(res.has_firecrawl_key ?? res.saved?.has_key);
    const revision = res.revision ?? res.saved?.revision ?? 0;
    const provider =
      res.provider ??
      res.saved?.provider ??
      (hasKey ? 'firecrawl' : 'local_playwright');
    return {
      ...res,
      provider,
      has_firecrawl_key: hasKey,
      revision,
      firecrawl_endpoint: res.firecrawl_endpoint ?? res.saved?.firecrawl_endpoint,
      updated_at: res.updated_at ?? res.saved?.updated_at,
    };
  },

  async saveCrawlServiceSettings(
    payload: SaveCrawlServiceSettingsPayload,
  ): Promise<CrawlServiceSettings> {
    const res = await apiRequest<CrawlServiceSettings>('/api/v1/crawl-service/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const hasKey = Boolean(res.has_firecrawl_key ?? res.saved?.has_key);
    const revision = res.revision ?? res.saved?.revision ?? 0;
    const provider =
      res.provider ??
      res.saved?.provider ??
      (hasKey ? 'firecrawl' : 'local_playwright');
    return {
      ...res,
      provider,
      has_firecrawl_key: hasKey,
      revision,
      firecrawl_endpoint: res.firecrawl_endpoint ?? res.saved?.firecrawl_endpoint,
      updated_at: res.updated_at ?? res.saved?.updated_at,
    };
  },

  /* ---- Watched Sites / Whitelist ---- */
  listWatchedSites(): Promise<WatchedSite[]> {
    return apiRequest<WatchedSite[]>('/api/v1/watched-sites');
  },

  createWatchedSite(payload: WatchedSiteInput): Promise<WatchedSite> {
    return apiRequest<WatchedSite>('/api/v1/watched-sites', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateWatchedSite(siteId: string, payload: Partial<WatchedSiteInput>): Promise<WatchedSite> {
    return apiRequest<WatchedSite>(`/api/v1/watched-sites/${encodeURIComponent(siteId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  deleteWatchedSite(siteId: string): Promise<void> {
    return apiRequest<void>(`/api/v1/watched-sites/${encodeURIComponent(siteId)}`, {
      method: 'DELETE',
    });
  },

  /* ---- Candidate Sites Discovery ---- */
  listCandidateSites(status?: CandidateSiteStatus): Promise<CandidateSite[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiRequest<CandidateSite[]>(`/api/v1/watched-sites/candidates${qs}`);
  },

  discoverCandidateSites(payload: DiscoverCandidateSitesPayload): Promise<CandidateSite[]> {
    return apiRequest<CandidateSite[]>('/api/v1/watched-sites/candidates/discover', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  confirmCandidateSite(
    candidateId: string,
    payload: ConfirmCandidateSitePayload,
  ): Promise<ConfirmCandidateSiteResponse> {
    return apiRequest<ConfirmCandidateSiteResponse>(
      `/api/v1/watched-sites/candidates/${encodeURIComponent(candidateId)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  /* ---- Isolated Panda Library ---- */
  listLibraryPandas(query?: string): Promise<LibraryPanda[]> {
    const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    return apiRequest<LibraryPanda[]>(`/api/v1/library/pandas${qs}`);
  },

  createLibraryPanda(payload: LibraryPandaInput): Promise<LibraryPanda> {
    return apiRequest<LibraryPanda>('/api/v1/library/pandas', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateLibraryPanda(
    pandaId: string,
    payload: Partial<LibraryPandaInput>,
  ): Promise<LibraryPanda> {
    return apiRequest<LibraryPanda>(`/api/v1/library/pandas/${encodeURIComponent(pandaId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  listLibraryPandaVersions(pandaId: string): Promise<LibraryPandaVersionRecord[]> {
    return apiRequest<LibraryPandaVersionRecord[]>(
      `/api/v1/library/pandas/${encodeURIComponent(pandaId)}/versions`,
    );
  },

  rollbackLibraryPanda(
    pandaId: string,
    payload: RollbackLibraryPandaPayload,
  ): Promise<RollbackLibraryPandaResponse> {
    return apiRequest<RollbackLibraryPandaResponse>(
      `/api/v1/library/pandas/${encodeURIComponent(pandaId)}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  /* ---- AI Active Research & Crawling Runs ---- */
  createResearchRun(payload: CreateResearchRunPayload): Promise<ResearchRunSummary> {
    return apiRequest<ResearchRunSummary>('/api/v1/research/runs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  listResearchRuns(limit = 20): Promise<ResearchRunSummary[]> {
    return apiRequest<ResearchRunSummary[]>(`/api/v1/research/runs?limit=${limit}`);
  },

  getResearchRunDetail(runId: string): Promise<ResearchRunDetail> {
    return apiRequest<ResearchRunDetail>(`/api/v1/research/runs/${encodeURIComponent(runId)}`);
  },

  cancelResearchRun(runId: string): Promise<ResearchRunSummary> {
    return apiRequest<ResearchRunSummary>(
      `/api/v1/research/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
    );
  },

  /* ---- Active Research Conflict Queue ---- */
  listResearchConflicts(status?: 'pending' | 'resolved'): Promise<ResearchConflictRecord[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiRequest<ResearchConflictRecord[]>(`/api/v1/research/conflicts${qs}`);
  },

  listReviewCards(status?: 'pending' | 'resolved'): Promise<ResearchReviewCard[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiRequest<ResearchReviewCard[]>(`/api/v1/research/review-cards${qs}`);
  },

  retriageRun(runId: string): Promise<RetriageRunResult> {
    return apiRequest<RetriageRunResult>(
      `/api/v1/research/runs/${encodeURIComponent(runId)}/retriage`,
      { method: 'POST' },
    );
  },

  resolveResearchConflict(
    conflictId: string,
    payload: ResolveResearchConflictPayload,
  ): Promise<ResearchConflictRecord> {
    return apiRequest<ResearchConflictRecord>(
      `/api/v1/research/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  /* ---- Read-only Research Copilot & Controlled Recheck ---- */
  copilotChat(payload: CopilotChatPayload): Promise<CopilotChatResponse> {
    return apiRequest<CopilotChatResponse>('/api/v1/research/copilot/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  recheckResearchConflict(
    conflictId: string,
    payload?: ConflictRecheckPayload,
  ): Promise<ConflictRecheckResponse> {
    return apiRequest<ConflictRecheckResponse>(
      `/api/v1/research/conflicts/${encodeURIComponent(conflictId)}/recheck`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
  },

  /* ---- Mini-Program Publish Queue & Exports ---- */
  listPublishQueue(status?: PublishQueueStatus): Promise<PublishQueueItem[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiRequest<PublishQueueItem[]>(`/api/v1/publish-queue${qs}`);
  },

  decidePublishQueueItem(
    itemId: string,
    payload: PublishQueueDecisionPayload,
  ): Promise<PublishQueueItem> {
    return apiRequest<PublishQueueItem>(
      `/api/v1/publish-queue/${encodeURIComponent(itemId)}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  batchDecidePublishQueueItems(
    payload: PublishQueueBatchDecisionPayload,
  ): Promise<PublishQueueBatchDecisionResult> {
    return apiRequest<PublishQueueBatchDecisionResult>('/api/v1/publish-queue/batch-decision', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async downloadPublishQueueExport(format: 'json' | 'xlsx'): Promise<{ fileName: string }> {
    const baseUrl = getApiBaseUrl();
    const { accessToken } = sessionStore.getSnapshot().auth;
    const headers = new Headers();
    if (accessToken) {
      headers.set('Authorization', `Bearer ${accessToken}`);
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/v1/publish-queue/export?format=${format}`, {
        method: 'GET',
        headers,
      });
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
    const fallbackName = `panda_publish_queue_${new Date().toISOString().slice(0, 10)}.${format}`;
    const fileName = extractFilenameFromDisposition(
      response.headers.get('Content-Disposition'),
      fallbackName,
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return { fileName };
  },
};
