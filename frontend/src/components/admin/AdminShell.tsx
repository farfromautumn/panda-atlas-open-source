import React, { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, Cloud, LogIn, LogOut, ShieldCheck, Sprout } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { workbenchRepository } from '@/services';
import { researchApi } from '@/services/researchApi';
import {
  canAccessOfficialScope,
  isDemoBrowseIdentity,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '@/services/sessionStore';
import { WorkspaceStatusStrip } from '@/components/WorkspaceStatusStrip';
import type { NavigateOptions, WorkbenchRoute } from '@/types/verification';

type AdminSection = 'home' | 'archive' | 'collect' | 'review' | 'publish' | 'health' | 'intelligence' | 'history' | 'settings';

const PRIMARY_NAV_ITEMS: Array<{ key: AdminSection; label: string; href: string }> = [
  { key: 'home', label: '工作台', href: '#/admin' },
  { key: 'intelligence', label: 'AI 运营中心', href: '#/intelligence' },
  { key: 'settings', label: '系统设置', href: '#/settings?tab=ai' },
];

const WORKBENCH_SECTIONS = new Set<AdminSection>(['home', 'archive', 'collect', 'review', 'publish', 'health', 'history']);
const WORKFLOW_SECTIONS = new Set<AdminSection>(['collect', 'review', 'publish']);

const WORKFLOW_NAV_ITEMS: Array<{ key: 'collect' | 'review' | 'publish'; label: string; href: string }> = [
  { key: 'collect', label: '采集消息', href: '#/admin/collect' },
  { key: 'review', label: '审核信息', href: '#/admin/review' },
  { key: 'publish', label: '发布更新', href: '#/admin/publish' },
];

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  reviewer: '审核员',
  viewer: '只读访客',
  guest_demo: '访客',
};

export function AdminShell({
  active,
  children,
  status,
  onNavigate,
}: {
  active: AdminSection;
  children: React.ReactNode;
  status?: React.ReactNode;
  onNavigate?: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}) {
  const { auth, health } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const viewerOnly = health?.mirrorReadOnly || isViewerRole(auth.user);
  const demoBrowse = isDemoBrowseIdentity(auth.user);
  const demoFull = Boolean(health?.demoFullExperience) && !viewerOnly;
  const inWorkflow = WORKFLOW_SECTIONS.has(active);
  const [workflowCounts, setWorkflowCounts] = useState<{ review: number | null; publish: number | null }>({
    review: null,
    publish: null,
  });

  useEffect(() => {
    if (!inWorkflow || !canRead) {
      return;
    }
    let cancelled = false;
    Promise.allSettled([
      researchApi.listReviewCards('pending'),
      researchApi.listPublishQueue('pending'),
    ]).then(([cards, queue]) => {
      if (cancelled) return;
      setWorkflowCounts({
        review: cards.status === 'fulfilled' ? cards.value.length : null,
        publish: queue.status === 'fulfilled' ? queue.value.length : null,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [inWorkflow, canRead, active]);

  const isPrimaryActive = (key: AdminSection): boolean =>
    key === 'home' ? WORKBENCH_SECTIONS.has(active) : active === key;

  return (
    <div className="bg-white text-[#0F172A] min-h-screen">
      <header className="bg-white sticky top-0 z-30 border-b border-slate-200">
        <div className="mx-auto flex h-14 w-full max-w-[1280px] items-center gap-3 px-3 sm:h-16 sm:gap-6 sm:px-5">
          <a href="#/admin" className="flex min-w-0 items-center gap-2 sm:gap-2.5">
            <span className="bg-[#1E3A5F] text-white flex size-9 shrink-0 items-center justify-center rounded-lg shadow-xs">
              <Sprout className="size-5" />
            </span>
            <span className="min-w-0 leading-tight">
              <span className="block truncate text-[14px] font-bold tracking-tight text-[#0F172A] sm:text-[15px]">熊猫万象 · AI 工作台</span>
              <span className="text-slate-500 hidden truncate text-[12px] min-[480px]:block">PANDA ATLAS · 机构底库与审核协同</span>
            </span>
          </a>
          <nav className="hidden min-w-0 flex-1 items-center gap-1 lg:flex" aria-label="工作台导航">
            {PRIMARY_NAV_ITEMS.map((item) => (
              <a
                key={item.key}
                href={item.href}
                className={
                  'rounded-full px-3.5 py-1.5 text-[13px] transition-colors ' +
                  (isPrimaryActive(item.key)
                    ? 'bg-[#0F172A] text-white font-semibold'
                    : 'text-slate-600 font-medium hover:bg-slate-100 hover:text-[#0F172A]')
                }
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
            <a
              href="#/"
              className="text-slate-500 hover:bg-slate-100 hover:text-[#0F172A] hidden rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors sm:inline-flex"
            >
              公众百科
            </a>
            {viewerOnly && (
              <Badge variant="outline" className="gap-1 border-slate-300 px-2 text-xs text-[#475569] sm:px-2.5">
                <ShieldCheck className="size-3" />
                <span className="sm:hidden">{demoBrowse ? '演示只读' : '只读'}</span>
                <span className="hidden sm:inline">{demoBrowse ? '演示浏览 · 只读' : '只读访问'}</span>
              </Badge>
            )}
            {demoFull && (
              <Badge
                variant="outline"
                title="可完整体验采集、审核、发布与互动，不影响本地与小程序正式库"
                className="gap-1 rounded-full border-[#1E3A5F]/25 bg-[#F1F5F9] px-2 text-[11.5px] font-semibold text-[#1E3A5F] sm:px-2.5 sm:text-xs"
              >
                <Cloud className="size-3" />
                <span className="sm:hidden">云端全量体验</span>
                <span className="hidden sm:inline">云端全量体验 · 独立演示库</span>
              </Badge>
            )}
            {auth.user ? (
              <>
                <span className="hidden text-right text-[12px] leading-tight sm:block">
                  <span className="block font-semibold text-[#0F172A]">{auth.user.display_name || auth.user.username}</span>
                  <span className="text-slate-500">{ROLE_LABELS[auth.user.role] ?? auth.user.role}</span>
                </span>
                {!demoBrowse && !demoFull && <Button
                  variant="ghost"
                  size="icon"
                  aria-label="退出登录"
                  title="退出登录"
                  onClick={() => {
                    workbenchRepository.logout().catch(() => {});
                    sessionStore.clearAuthSession();
                    if (onNavigate) onNavigate('overview');
                  }}
                >
                  <LogOut className="size-4" />
                </Button>}
              </>
            ) : (
              <Button size="sm" onClick={() => sessionStore.openLoginModal('请先登录工作台账号。')}>
                <LogIn className="size-4" /> 登录
              </Button>
            )}
          </div>
        </div>
        <nav className="border-slate-200 flex items-center gap-1 overflow-x-auto border-t px-3 py-2 lg:hidden [scrollbar-width:none]" aria-label="工作台导航">
          {PRIMARY_NAV_ITEMS.map((item) => (
            <a
              key={item.key}
              href={item.href}
              className={
                'shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[12.5px] ' +
                (isPrimaryActive(item.key)
                  ? 'bg-[#0F172A] text-white font-semibold'
                  : 'text-slate-600 font-medium')
              }
            >
              {item.label}
            </a>
          ))}
          <a
            href="#/"
            className="text-slate-600 shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[12.5px] font-medium sm:hidden"
          >
            公众百科
          </a>
        </nav>
      </header>
      {inWorkflow && (
        <nav className="border-slate-200 bg-white border-b" aria-label="业务流程导航">
          <div className="mx-auto flex w-full max-w-[1280px] items-center gap-x-2 overflow-x-auto px-3 py-2 text-[13px] sm:px-5 sm:py-2.5 [scrollbar-width:none]">
            <a
              href="#/admin"
              className="text-slate-600 hover:bg-slate-100 hover:text-[#0F172A] inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 font-medium transition-colors"
            >
              <ArrowLeft className="size-3.5" /> 返回首页
            </a>
            <span aria-hidden="true" className="bg-slate-200 mx-1 h-4 w-px shrink-0" />
            {WORKFLOW_NAV_ITEMS.map((item, idx) => {
              const isItemActive = active === item.key;
              const count =
                item.key === 'review'
                  ? workflowCounts.review
                  : item.key === 'publish'
                    ? workflowCounts.publish
                    : null;
              return (
                <React.Fragment key={item.key}>
                  {idx > 0 && <ChevronRight aria-hidden="true" className="text-slate-400 size-4 shrink-0" />}
                  <a
                    href={item.href}
                    className={
                      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 transition-colors ' +
                      (isItemActive
                        ? 'bg-[#0F172A] text-white font-semibold'
                        : 'text-slate-600 font-medium hover:bg-slate-100 hover:text-[#0F172A]')
                    }
                  >
                    <span>{item.label}</span>
                    {count !== null && (
                      <span
                        className={
                          'inline-flex min-w-[20px] items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-semibold leading-none ' +
                          (isItemActive
                            ? 'bg-white/20 text-white'
                            : 'bg-slate-100 text-[#0F172A]')
                        }
                      >
                        {count}
                      </span>
                    )}
                  </a>
                </React.Fragment>
              );
            })}
          </div>
        </nav>
      )}
      {status ?? <WorkspaceStatusStrip connectionOnly />}
      <main className="mx-auto w-full max-w-[1280px] px-4 pb-28 pt-6 sm:px-5 sm:pb-10 sm:pt-8">{children}</main>
      <footer className="border-slate-200 text-slate-500 border-t px-4 py-6 text-center text-[12px]">
        隔离资料库人工审核工作台 · 批准前不会改动小程序线上数据。
      </footer>
    </div>
  );
}

export function AdminPageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3 sm:mb-7 sm:gap-4">
      <div className="min-w-0">
        {eyebrow && (
          <p className="text-[#1E3A5F] mb-1.5 text-[12.5px] font-semibold tracking-wide">{eyebrow}</p>
        )}
        <h1 className="text-[26px] font-bold leading-tight tracking-tight text-[#0F172A] sm:text-[30px]">{title}</h1>
        {description && (
          <div className="text-slate-600 mt-2 max-w-3xl text-[13.5px] leading-relaxed">{description}</div>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function AdminLoginGate({ message }: { message?: string }) {
  return (
    <Card className="mx-auto mt-10 max-w-xl border-slate-200 shadow-sm">
      <CardContent className="flex flex-col items-center gap-3 pt-6 pb-2 text-center">
        <span className="bg-[#F1F5F9] text-[#1E3A5F] flex size-12 items-center justify-center rounded-xl">
          <ShieldCheck className="size-6" />
        </span>
        <h2 className="text-lg font-semibold text-[#0F172A]">需要工作台账号</h2>
        <p className="text-slate-600 max-w-md text-[13px] leading-relaxed">
          {message ?? '登录后可读取机构底库、审核待办与真实 AI 运营数据。只读账号可以完整查看，但不会写入任何内容。'}
        </p>
        <Button className="mt-2" onClick={() => sessionStore.openLoginModal('请使用工作台账号登录。')}>
          <LogIn className="size-4" /> 登录工作台
        </Button>
      </CardContent>
    </Card>
  );
}

export function ReadonlyNotice() {
  return (
    <div className="bg-[#FFFBEB] text-[12.5px] text-[#92400E] rounded-lg border border-[#FDE68A] px-4 py-2.5">
      当前账号为只读访问，页面可完整查看，但审核、采集和发布按钮不会写入数据。
    </div>
  );
}

export function formatDateTime(value?: string | null, fallback = '暂无记录'): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatDate(value?: string | null, fallback = '暂无记录'): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export type { AdminSection };
