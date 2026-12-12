import { useEffect, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  ClipboardCheck,
  Clock3,
  HeartPulse,
  History,
  Newspaper,
  Send,
} from 'lucide-react';

import { AdminLoginGate, AdminShell, formatDateTime } from '@/components/admin/AdminShell';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { researchApi } from '@/services/researchApi';
import { canAccessOfficialScope, useSessionStore } from '@/services/sessionStore';
import type { DbHealthReport } from '@/types/research';
import type { NavigateOptions, WorkbenchRoute } from '@/types/verification';

interface AdminHomePageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

interface HomeSnapshot {
  pendingReview: number | null;
  pendingPublish: number | null;
  lastCollectedAt: string | null;
  health: DbHealthReport | null;
}

export function AdminHomePage({ onNavigate: _onNavigate }: AdminHomePageProps) {
  const { auth } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const [snapshot, setSnapshot] = useState<HomeSnapshot>({
    pendingReview: null,
    pendingPublish: null,
    lastCollectedAt: null,
    health: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!canRead) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError('');
    Promise.allSettled([
      researchApi.listReviewCards('pending'),
      researchApi.listPublishQueue('pending'),
      researchApi.listResearchRuns(1),
      researchApi.getDbHealth(),
    ])
      .then(([cards, queue, runs, health]) => {
        if (!active) return;
        const failures = [cards, queue, runs, health].filter((item) => item.status === 'rejected');
        setSnapshot({
          pendingReview: cards.status === 'fulfilled' ? cards.value.length : null,
          pendingPublish: queue.status === 'fulfilled' ? queue.value.length : null,
          lastCollectedAt:
            runs.status === 'fulfilled' && runs.value[0]?.created_at ? runs.value[0].created_at : null,
          health: health.status === 'fulfilled' ? health.value : null,
        });
        if (failures.length === 4) setError('暂时无法连接工作区数据，请稍后刷新重试。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [canRead]);

  const tasks = [
    {
      key: 'collect',
      title: '查找最新消息',
      description: '从 7 家官方来源检索动态并整理候选修订。',
      iconTone: 'bg-[#F1F5F9] text-[#1E3A5F]',
      meta:
        snapshot.lastCollectedAt !== null
          ? `上次采集 ${formatDateTime(snapshot.lastCollectedAt)}`
          : loading
            ? '正在读取…'
            : '从官方来源开始',
      href: '#/admin/collect',
      icon: Newspaper,
      action: '开始采集',
    },
    {
      key: 'review',
      title: '审核百科信息',
      description: '对照原文与 AI 建议，直接决定采纳或保留。',
      iconTone: 'bg-[#0F172A] text-white',
      meta:
        snapshot.pendingReview === null
          ? loading
            ? '正在统计…'
            : '待办数量暂不可用'
          : snapshot.pendingReview > 0
            ? `${snapshot.pendingReview} 条待确认`
            : '暂无待确认',
      href: '#/admin/review',
      icon: ClipboardCheck,
      action: snapshot.pendingReview ? `去审核（${snapshot.pendingReview}）` : '查看审核',
      emphasis: Boolean(snapshot.pendingReview),
    },
    {
      key: 'publish',
      title: '发布百科更新',
      description: '核对新旧字段差异，批量批准或导出清单。',
      iconTone: 'bg-[#F1F5F9] text-[#0F172A]',
      meta:
        snapshot.pendingPublish === null
          ? loading
            ? '正在统计…'
            : '数量暂不可用'
          : snapshot.pendingPublish > 0
            ? `${snapshot.pendingPublish} 条待发布`
            : '暂无待发布',
      href: '#/admin/publish',
      icon: Send,
      action: snapshot.pendingPublish ? `去发布（${snapshot.pendingPublish}）` : '查看发布',
    },
  ];

  const healthLabel = snapshot.health
    ? `${snapshot.health.duplicate_studbook_group_count} 组重号`
    : loading
      ? '正在体检'
      : '立即体检';

  return (
    <AdminShell active="home">
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <div className="mx-auto max-w-[760px] pt-6 sm:pt-12">
          <div className="mb-8 text-center">
            <h1 className="text-[32px] font-extrabold leading-tight tracking-tight text-[#0F172A] sm:text-[36px]">
              今天需要做什么？
            </h1>
            <p className="text-slate-600 mx-auto mt-2.5 max-w-lg text-[14px]">
              采集、审核、发布三步推进，点卡片即可开始。
            </p>
          </div>

          {error && (
            <div className="bg-[var(--pw-danger)] text-destructive mb-5 rounded-xl px-4 py-3 text-[13px]">
              {error}
            </div>
          )}

          <div className="space-y-3 sm:space-y-4">
            {tasks.map((task) => {
              const Icon = task.icon;
              return (
                <a
                  key={task.key}
                  href={task.href}
                  className={
                    'group flex flex-col gap-4 rounded-xl border px-4 py-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all hover:-translate-y-0.5 sm:items-center sm:gap-5 sm:px-6 sm:py-5 ' +
                    'sm:flex-row ' +
                    (task.emphasis
                      ? 'border-[#1E3A5F]/40 bg-[#F8FAFC] hover:border-[#1E3A5F] hover:shadow-[0_12px_28px_-20px_rgba(30,58,95,0.22)]'
                      : 'bg-white border-slate-200 hover:border-slate-300 hover:shadow-[0_12px_28px_-20px_rgba(15,23,42,0.12)]')
                  }
                >
                  <span className={`flex size-11 shrink-0 items-center justify-center rounded-lg transition-transform group-hover:scale-105 sm:size-12 ${task.iconTone}`}>
                    <Icon className="size-6" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-[16px] font-bold tracking-tight text-[#0F172A] sm:text-[17px]">{task.title}</span>
                      {task.emphasis && <Badge variant="amber" className="font-semibold">有 {snapshot.pendingReview} 条待办</Badge>}
                    </span>
                    <span className="text-slate-600 mt-1 block text-[13px] leading-relaxed">
                      {task.description}
                    </span>
                    <span className="text-[#0F172A] mt-1.5 block text-[12.5px] font-semibold">{task.meta}</span>
                  </span>
                  <span
                    className="flex w-full shrink-0 items-center justify-center gap-1 rounded-full bg-[#1E3A5F] px-4 py-2 text-[13px] font-semibold text-white transition-colors group-hover:bg-[#16293F] sm:w-auto sm:py-1.5"
                  >
                    {task.action}
                    <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </a>
              );
            })}
          </div>

          {loading && (
            <div className="mt-4 grid gap-2">
              <Skeleton className="h-3 w-40" />
            </div>
          )}

          <div className="mt-10 flex flex-wrap items-center justify-center gap-x-6 gap-y-3 border-t border-slate-200 pt-6 text-[13px]">
            <a href="#/admin/health" className="text-slate-600 hover:text-[#1E3A5F] inline-flex items-center gap-1.5 font-medium transition-colors">
              <HeartPulse className="size-4" /> 机构底库体检
              <Badge variant={snapshot.health && snapshot.health.duplicate_studbook_group_count > 0 ? 'danger' : 'muted'} className="ml-0.5">
                {healthLabel}
              </Badge>
            </a>
            <a href="#/archive" className="text-slate-600 hover:text-[#1E3A5F] inline-flex items-center gap-1.5 font-medium transition-colors">
              <BookOpen className="size-4" /> 熊猫档案
            </a>
            <a href="#/history" className="text-slate-600 hover:text-[#1E3A5F] inline-flex items-center gap-1.5 font-medium transition-colors">
              <History className="size-4" /> 历史记录
            </a>
          </div>

          {snapshot.health && (
            <p className="text-slate-500 mt-4 flex items-center justify-center gap-1 text-center text-[12px]">
              <Clock3 className="size-3" /> 体检耗时 {snapshot.health.scan_ms} 毫秒 · 零 AI 算力 ·
              ¥{snapshot.health.ai_cost_cny.toFixed(2)}
            </p>
          )}
        </div>
      )}
    </AdminShell>
  );
}
