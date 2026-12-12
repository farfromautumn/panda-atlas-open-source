import React, { lazy, Suspense, useEffect, useState } from 'react';
import { LoginModal } from './components/LoginModal';
import { workbenchRepository } from './services';
import { copilotStore } from './services/copilotStore';
import { PublicWikiApp, readPublicPageRoute, type PublicPageRoute } from './public-wiki';
import {
  COLD_START_RETRY_INTERVAL_MS,
  markColdStartStart,
  resetColdStart,
} from './services/coldStart';
import { useSessionStore } from './services/sessionStore';
import {
  IntakeTabKey,
  NavigateOptions,
  SettingsTabKey,
  WorkbenchRoute,
} from './types/verification';

const CopilotFloatingWidget = lazy(() =>
  import('./components/CopilotFloatingWidget').then((module) => ({ default: module.CopilotFloatingWidget })),
);
const IntakeReviewPage = lazy(() =>
  import('./components/IntakePanel').then((module) => ({ default: module.IntakeReviewPage })),
);
const AdminCollectPage = lazy(() =>
  import('./pages/AdminCollectPage').then((module) => ({ default: module.AdminCollectPage })),
);
const AdminHealthPage = lazy(() =>
  import('./pages/AdminHealthPage').then((module) => ({ default: module.AdminHealthPage })),
);
const AdminHomePage = lazy(() =>
  import('./pages/AdminHomePage').then((module) => ({ default: module.AdminHomePage })),
);
const AdminPublishPage = lazy(() =>
  import('./pages/AdminPublishPage').then((module) => ({ default: module.AdminPublishPage })),
);
const AdminReviewPage = lazy(() =>
  import('./pages/AdminReviewPage').then((module) => ({ default: module.AdminReviewPage })),
);
const AgentObservabilityPage = lazy(() =>
  import('./pages/AgentObservabilityPage').then((module) => ({ default: module.AgentObservabilityPage })),
);
const CoverPage = lazy(() =>
  import('./pages/CoverPage').then((module) => ({ default: module.CoverPage })),
);
const HistoryExportPage = lazy(() =>
  import('./pages/HistoryExportPage').then((module) => ({ default: module.HistoryExportPage })),
);
const IntakePage = lazy(() =>
  import('./pages/IntakePage').then((module) => ({ default: module.IntakePage })),
);
const PandaArchivePage = lazy(() =>
  import('./pages/PandaArchivePage').then((module) => ({ default: module.PandaArchivePage })),
);
const ReviewWorkbenchPage = lazy(() =>
  import('./pages/ReviewWorkbenchPage').then((module) => ({ default: module.ReviewWorkbenchPage })),
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((page) => ({ default: page.SettingsPage })),
);

interface ParsedHashRoute {
  route: WorkbenchRoute;
  entryId?: string;
  batchId?: string;
  tab?: string;
  intake?: boolean;
  pandaId?: string;
  conflictId?: string;
  runId?: string;
  publicPage?: PublicPageRoute;
  canonicalHash: string;
}

const VALID_SETTINGS_TABS = new Set<SettingsTabKey>(['ai', 'banners', 'sources', 'experiences', 'account']);
const VALID_INTAKE_TABS = new Set<IntakeTabKey>(['active', 'excel']);

function normalizeSettingsTab(raw: string | null): SettingsTabKey {
  if (raw && VALID_SETTINGS_TABS.has(raw as SettingsTabKey)) {
    return raw as SettingsTabKey;
  }
  return 'ai';
}

function normalizeIntakeTab(raw: string | null): IntakeTabKey {
  if (raw && VALID_INTAKE_TABS.has(raw as IntakeTabKey)) {
    return raw as IntakeTabKey;
  }
  return 'active';
}

function buildHash(route: WorkbenchRoute, options?: NavigateOptions): string {
  if (route === 'overview') return '#/overview';
  if (route === 'intake') {
    const tab = normalizeIntakeTab(options?.tab ?? null);
    return `#/intake?tab=${tab}`;
  }
  if (route === 'archive') {
    return options?.pandaId
      ? `#/archive?panda=${encodeURIComponent(options.pandaId)}`
      : '#/archive';
  }
  if (route === 'review') {
    const params = new URLSearchParams();
    if (options?.entryId) params.set('entry', options.entryId);
    if (options?.batchId) params.set('batch', options.batchId);
    if (options?.intake) params.set('intake', '1');
    if (options?.conflictId) params.set('conflict', options.conflictId);
    return params.size ? `#/review?${params}` : '#/review';
  }
  if (route === 'agent-center') {
    const params = new URLSearchParams();
    if (options?.conflictId) params.set('conflict', options.conflictId);
    if (options?.runId) params.set('run', options.runId);
    return params.size ? `#/agent-center?${params}` : '#/agent-center';
  }
  if (route === 'export') return '#/export';
  if (route === 'health') return '#/admin/health';
  if (route === 'history') return '#/history';
  if (route === 'settings') {
    const tab = normalizeSettingsTab(options?.tab ?? null);
    return `#/settings?tab=${tab}`;
  }
  return '#/';
}

function readRouteFromHash(): ParsedHashRoute {
  const rawHash = window.location.hash || '#/';
  const cleanHash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const [pathPart, queryPart] = cleanHash.split('?');
  const params = new URLSearchParams(queryPart ?? '');
  const entryId = params.get('entry') ?? undefined;
  const batchId = params.get('batch') ?? undefined;

  const publicPage = readPublicPageRoute(pathPart);
  if (publicPage) {
    return { route: 'cover', publicPage, canonicalHash: rawHash };
  }

  if (pathPart === '/admin' || pathPart === '/overview') {
    return {
      route: 'overview',
      canonicalHash: pathPart === '/admin' ? '#/admin' : '#/overview',
    };
  }
  if (pathPart === '/admin/collect' || pathPart === '/collect') {
    return { route: 'intake', tab: 'active', canonicalHash: '#/admin/collect' };
  }
  if (pathPart === '/intake' || pathPart === '/active-intake') {
    const tab = normalizeIntakeTab(pathPart === '/active-intake' ? 'active' : params.get('tab'));
    return {
      route: 'intake',
      tab,
      canonicalHash: pathPart === '/active-intake' ? '#/admin/collect' : `#/intake?tab=${tab}`,
    };
  }
  if (pathPart === '/tasks') {
    return { route: 'intake', tab: 'excel', canonicalHash: '#/intake?tab=excel' };
  }
  if (pathPart === '/archive') {
    const pandaId = params.get('panda') ?? undefined;
    return {
      route: 'archive',
      pandaId,
      canonicalHash: buildHash('archive', { pandaId }),
    };
  }
  if (pathPart === '/admin/review') {
    const conflictId = params.get('conflict') ?? undefined;
    return {
      route: 'review',
      conflictId,
      canonicalHash: conflictId
        ? `#/admin/review?conflict=${encodeURIComponent(conflictId)}`
        : '#/admin/review',
    };
  }
  if (pathPart === '/review') {
    const intake = params.get('intake') === '1';
    const conflictId = params.get('conflict') ?? undefined;
    return {
      route: 'review',
      entryId,
      batchId,
      intake,
      conflictId,
      canonicalHash: buildHash('review', { entryId, batchId, intake, conflictId }),
    };
  }
  if (pathPart === '/intelligence' || pathPart === '/agent-center') {
    const conflictId = params.get('conflict') ?? undefined;
    const runId = params.get('run') ?? undefined;
    return {
      route: 'agent-center',
      conflictId,
      runId,
      canonicalHash:
        pathPart === '/intelligence'
          ? `#/intelligence${params.size ? `?${params}` : ''}`
          : buildHash('agent-center', { conflictId, runId }),
    };
  }
  if (pathPart === '/admin/publish') {
    return { route: 'export', canonicalHash: '#/admin/publish' };
  }
  if (pathPart === '/export') {
    return { route: 'export', canonicalHash: '#/export' };
  }
  if (pathPart === '/history') {
    return { route: 'history', canonicalHash: '#/history' };
  }
  if (pathPart === '/admin/health') {
    return { route: 'health', canonicalHash: '#/admin/health' };
  }
  if (pathPart === '/settings') {
    const tab = normalizeSettingsTab(params.get('tab'));
    return { route: 'settings', tab, canonicalHash: `#/settings?tab=${tab}` };
  }
  if (pathPart === '/ai-settings') {
    return { route: 'settings', tab: 'ai', canonicalHash: '#/settings?tab=ai' };
  }
  if (pathPart === '/sources') {
    return { route: 'settings', tab: 'sources', canonicalHash: '#/settings?tab=sources' };
  }
  if (pathPart === '/experience' || pathPart === '/experiences') {
    return { route: 'settings', tab: 'experiences', canonicalHash: '#/settings?tab=experiences' };
  }
  return { route: 'cover', canonicalHash: '#/' };
}

function syncCanonicalHash(parsed: ParsedHashRoute) {
  if (parsed.route !== 'cover' && window.location.hash !== parsed.canonicalHash) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}${parsed.canonicalHash}`,
    );
  }
}

export const App: React.FC = () => {
  const [routeState, setRouteState] = useState<ParsedHashRoute>(() => readRouteFromHash());
  const { dataMode, datasetScope, auth, health } = useSessionStore();
  const backendDown = health?.reachable === false;

  useEffect(() => {
    syncCanonicalHash(readRouteFromHash());
    const onHashChange = () => {
      const next = readRouteFromHash();
      syncCanonicalHash(next);
      setRouteState(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    copilotStore.setRoute(routeState.route);
  }, [routeState.route]);

  useEffect(() => {
    let active = true;
    void workbenchRepository.checkHealth().then((status) => {
      if (active && (auth.accessToken || status.demoOpenReadonly || status.demoFullExperience)) {
        return workbenchRepository.getCurrentUser();
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [dataMode, auth.accessToken]);

  // Cold-start auto-retry: while the backend is unreachable, probe health and the
  // current user every few seconds; stop as soon as the connection is back.
  useEffect(() => {
    if (!backendDown) {
      if (health?.reachable) resetColdStart();
      return;
    }
    markColdStartStart();
    const probe = async () => {
      const status = await workbenchRepository.checkHealth().catch(() => null);
      if (status?.reachable && (auth.accessToken || status.demoOpenReadonly || status.demoFullExperience)) {
        await workbenchRepository.getCurrentUser().catch(() => {});
      }
    };
    const timer = window.setInterval(probe, COLD_START_RETRY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [backendDown, health?.reachable, auth.accessToken]);

  const navigateTo = (target: WorkbenchRoute, options?: NavigateOptions) => {
    const nextHash = buildHash(target, options);
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
    setRouteState({
      route: target,
      entryId: options?.entryId,
      batchId: options?.batchId,
      tab: options?.tab,
      intake: options?.intake,
      pandaId: options?.pandaId,
      conflictId: options?.conflictId,
      runId: options?.runId,
      canonicalHash: nextHash,
    });
    window.scrollTo(0, 0);
  };

  const usesAdminReview =
    routeState.route === 'review' &&
    !routeState.intake &&
    !routeState.entryId &&
    !routeState.batchId;
  const showCopilot =
    routeState.route !== 'cover' &&
    !usesAdminReview &&
    (Boolean(auth.accessToken) || Boolean(health?.demoOpenReadonly) || Boolean(health?.demoFullExperience));

  return (
    <React.Fragment key={`${dataMode}:${datasetScope}:${auth.user?.role}:${auth.user?.username}`}>
      <Suspense fallback={<RouteLoading />}>
        {routeState.route === 'cover' && (
          routeState.publicPage
            ? <PublicWikiApp page={routeState.publicPage} />
            : <CoverPage onNavigate={navigateTo} />
        )}
        {routeState.route === 'overview' && <AdminHomePage onNavigate={navigateTo} />}
        {routeState.route === 'intake' && normalizeIntakeTab(routeState.tab ?? null) === 'excel' && (
          <IntakePage onNavigate={navigateTo} />
        )}
        {routeState.route === 'intake' && normalizeIntakeTab(routeState.tab ?? null) !== 'excel' && (
          <AdminCollectPage onNavigate={navigateTo} />
        )}
        {routeState.route === 'archive' && (
          <PandaArchivePage initialPandaId={routeState.pandaId} onNavigate={navigateTo} />
        )}
        {routeState.route === 'review' && routeState.intake && (
          <IntakeReviewPage onNavigate={navigateTo} />
        )}
        {routeState.route === 'review' && !routeState.intake && (routeState.entryId || routeState.batchId) && (
          <ReviewWorkbenchPage
            initialEntryId={routeState.entryId}
            batchId={routeState.batchId}
            initialConflictId={routeState.conflictId}
            onNavigate={navigateTo}
          />
        )}
        {routeState.route === 'review' && !routeState.intake && !routeState.entryId && !routeState.batchId && (
          <AdminReviewPage
            initialConflictId={routeState.conflictId}
            onNavigate={navigateTo}
          />
        )}
        {routeState.route === 'agent-center' && (
          <AgentObservabilityPage
            initialConflictId={routeState.conflictId}
            initialRunId={routeState.runId}
            onNavigate={navigateTo}
          />
        )}
        {routeState.route === 'health' && <AdminHealthPage />}
        {routeState.route === 'history' && <HistoryExportPage onNavigate={navigateTo} />}
        {routeState.route === 'export' && <AdminPublishPage onNavigate={navigateTo} />}
        {routeState.route === 'settings' && (
          <SettingsPage
            activeTab={normalizeSettingsTab(routeState.tab ?? null)}
            onNavigate={navigateTo}
          />
        )}
      </Suspense>
      {showCopilot && (
        <Suspense fallback={null}>
          <CopilotFloatingWidget activeRoute={routeState.route} onNavigate={navigateTo} />
        </Suspense>
      )}
      <LoginModal />
    </React.Fragment>
  );
};

function RouteLoading() {
  return (
    <div role="status" className="min-h-screen bg-background px-5 pt-16">
      <div className="mx-auto max-w-[780px] motion-safe:animate-pulse">
        <p className="mb-4 text-sm text-primary">正在打开页面…</p>
        <div aria-hidden="true" className="mb-4 h-7 w-44 rounded-lg bg-secondary" />
        <div aria-hidden="true" className="h-52 rounded-2xl border border-border bg-card" />
      </div>
    </div>
  );
}

export default App;
