import React, { useEffect, useRef, useState } from 'react';
import { workbenchRepository } from '../services';
import { coldStartElapsedSeconds, coldStartStatusText } from '../services/coldStart';
import { useSessionStore } from '../services/sessionStore';
import { AIServiceStatus, NavigateOptions, WorkbenchRoute } from '../types/verification';

const AI_WARNING_LABELS: Record<Exclude<AIServiceStatus, 'ready'>, string> = {
  test_only: 'AI 已保存密钥 · 当前仅开启连接测试（业务调用待授权）',
  unconfigured: '尚未配置 AI 模型 API Key',
  attention: 'AI 服务连接异常，需检查密钥或代理配置',
  budget_reached: '本月 AI 费用已达预算上限',
  unavailable: '服务端密钥存储暂未启用',
};

const AUTO_RELOAD_GUARD_KEY = 'pv_coldstart_autoreload_at';
const AUTO_RELOAD_GUARD_MS = 60_000;
const AUTO_RELOAD_DELAY_MS = 600;

function canAutoReload(): boolean {
  try {
    const raw = window.sessionStorage.getItem(AUTO_RELOAD_GUARD_KEY);
    const last = raw ? Number(raw) : 0;
    return !Number.isFinite(last) || Date.now() - last > AUTO_RELOAD_GUARD_MS;
  } catch {
    return false;
  }
}

function markAutoReload(): void {
  try {
    window.sessionStorage.setItem(AUTO_RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // Without storage the single-reload guarantee is unenforceable; skip reloading.
  }
}

const ColdStartSpinner: React.FC = () => (
  <span
    aria-hidden="true"
    className="inline-block w-3 h-3 shrink-0 rounded-full border-2 border-[var(--status-verify)] border-t-transparent animate-spin"
  />
);

interface WorkspaceStatusStripProps {
  onNavigate?: (route: WorkbenchRoute, options?: NavigateOptions) => void;
  onRefreshAfterModeChange?: () => void;
  connectionOnly?: boolean;
}

export const WorkspaceStatusStrip: React.FC<WorkspaceStatusStripProps> = ({
  onNavigate,
  onRefreshAfterModeChange,
  connectionOnly = false,
}) => {
  const session = useSessionStore();
  const apiDown = Boolean(session.health && !session.health.reachable);
  const aiStatus = session.health?.reachable ? session.health.aiServiceStatus : undefined;
  const hasAiWarning = !connectionOnly && Boolean(aiStatus && aiStatus !== 'ready');
  const authNotice = connectionOnly ? null : session.lastAuthNotice;

  const [elapsedSeconds, setElapsedSeconds] = useState<number>(() => coldStartElapsedSeconds());
  const [recovering, setRecovering] = useState(false);
  const wasDownRef = useRef(false);
  const reloadTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!apiDown) return;
    const tick = () => setElapsedSeconds(coldStartElapsedSeconds());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [apiDown]);

  useEffect(() => {
    const reachable = session.health?.reachable;
    if (reachable === false) {
      wasDownRef.current = true;
      return;
    }
    if (reachable !== true || !wasDownRef.current) return;
    wasDownRef.current = false;
    if (onRefreshAfterModeChange) {
      onRefreshAfterModeChange();
      return;
    }
    if (!canAutoReload()) return;
    setRecovering(true);
    reloadTimerRef.current = window.setTimeout(() => {
      markAutoReload();
      window.location.reload();
    }, AUTO_RELOAD_DELAY_MS);
  }, [session.health?.reachable, onRefreshAfterModeChange]);

  useEffect(
    () => () => {
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
      }
    },
    [],
  );

  const handleRetryConnect = async () => {
    const status = await workbenchRepository.checkHealth().catch(() => null);
    if (
      status?.reachable &&
      (session.auth.accessToken || status.demoOpenReadonly || status.demoFullExperience)
    ) {
      await workbenchRepository.getCurrentUser().catch(() => {});
    }
  };

  const goToAiSettings = () => {
    if (onNavigate) {
      onNavigate('settings', { tab: 'ai' });
    } else {
      window.location.hash = '#/settings?tab=ai';
    }
  };

  if (!apiDown && !hasAiWarning && !authNotice && !recovering) {
    return null;
  }

  return (
    <div
      role="status"
      aria-label="运行与服务状态提示"
      className="px-3 sm:px-6 2xl:px-10 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-2 text-[12px] shrink-0"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[var(--ink-secondary)]">
        {apiDown && (
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--status-verify)]">
            <ColdStartSpinner />
            <span>{coldStartStatusText(elapsedSeconds)}</span>
            <span className="font-mono-num text-[var(--ink-secondary)]">
              已等待 {elapsedSeconds} 秒
            </span>
          </span>
        )}

        {recovering && (
          <span className="inline-flex items-center gap-2 text-[var(--status-verify)]">
            <ColdStartSpinner />
            <span>已连接，正在加载…</span>
          </span>
        )}

        {hasAiWarning && aiStatus && aiStatus !== 'ready' && (
          <span
            className={
              aiStatus === 'attention' || aiStatus === 'unavailable'
                ? 'text-[var(--status-conflict)]'
                : 'text-[var(--status-verify)]'
            }
          >
            {AI_WARNING_LABELS[aiStatus]}
          </span>
        )}

        {authNotice && (
          <span className="text-[var(--status-verify)]">{authNotice}</span>
        )}
      </div>

      <div className="flex items-center gap-3 shrink-0">
        {apiDown && (
          <button
            type="button"
            onClick={handleRetryConnect}
            className="text-[var(--ink-primary)] underline underline-offset-2"
          >
            立即重试
          </button>
        )}

        {hasAiWarning && (
          <button
            type="button"
            onClick={goToAiSettings}
            className="text-[var(--ink-primary)] font-medium underline underline-offset-2"
          >
            {aiStatus === 'test_only' ? '查看 AI 设置 →' : '去系统设置配置 Key →'}
          </button>
        )}
      </div>
    </div>
  );
};
