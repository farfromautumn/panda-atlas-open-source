import { useEffect, useState } from 'react';
import { ArrowRight, History, Info } from 'lucide-react';

import { AdminLoginGate, AdminPageHeader, AdminShell } from '@/components/admin/AdminShell';
import { PublishQueueSection } from '@/components/PublishQueueSection';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { researchApi } from '@/services/researchApi';
import { canAccessOfficialScope, useSessionStore } from '@/services/sessionStore';
import type { OperationsSummary } from '@/types/research';
import type { NavigateOptions, WorkbenchRoute } from '@/types/verification';

interface AdminPublishPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const PUBLISH_GUIDE: Array<{ title: string; body: string }> = [
  {
    title: '隔离业务库更新',
    body: '无冲突采信或冲突裁决通过后，系统会先把更新事务性写入本地隔离业务库，并留下版本记录；它不影响小程序线上内容。',
  },
  {
    title: '人工批准发布',
    body: '批准只表示同意本次修改进入发布流程，需要审核人员逐条或批量确认，自动写入业务库不等于已发布小程序。',
  },
  {
    title: '小程序同步',
    body: '已批准的更新会进入小程序同步清单，小程序下次读取时展示新内容；本次不会自动改写生产环境。',
  },
  {
    title: '版本回滚',
    body: '每次修改都会保留版本记录，发现不合适时可以前往「发布历史与回滚」恢复到上一版。',
  },
];

export function AdminPublishPage({ onNavigate }: AdminPublishPageProps) {
  const { auth } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const [summary, setSummary] = useState<OperationsSummary | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    if (!canRead) {
      setSummary(null);
      return;
    }
    let active = true;
    researchApi
      .getOperationsSummary()
      .then((value) => {
        if (active) setSummary(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [canRead, refresh]);

  const loop = summary?.publish_loop;

  return (
    <AdminShell active="publish" onNavigate={onNavigate}>
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <>
          <AdminPageHeader
            eyebrow="第 3 步 · 发布更新"
            title="确认后，再同步到小程序"
            description="核对新旧字段差异后直接批准，支持多选批量同步。"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                {loop && (
                  <>
                    <Badge variant="amber">待确认 {loop.counts.pending}</Badge>
                    <Badge variant="secondary">已批准 {loop.counts.approved}</Badge>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setGuideOpen(true)}
                  className="text-[#1E3A5F] inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-[12.5px] font-medium hover:bg-[#F1F5F9]"
                >
                  <Info className="size-4" /> 使用说明
                </button>
                <a
                  href="#/history"
                  className="text-[#1E3A5F] inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-[12.5px] font-medium hover:bg-[#F1F5F9]"
                >
                  <History className="size-4" /> 发布历史与回滚
                </a>
              </div>
            }
          />

          <div className="w-full min-w-0 max-w-full rounded-xl border border-slate-200 bg-white p-2 shadow-sm sm:p-4">
            <PublishQueueSection
              onNavigate={onNavigate}
              onDecisionCompleted={() => setRefresh((value) => value + 1)}
            />
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-slate-300 bg-white px-4 py-3 text-[12.5px]">
            <span className="text-slate-600">
              想先回看冲突明细？
            </span>
            <a href="#/admin/review" className="text-[#1E3A5F] inline-flex items-center gap-1 font-semibold hover:underline">
              回到审核 <ArrowRight className="size-3.5" />
            </a>
          </div>

          <Dialog open={guideOpen} onOpenChange={setGuideOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>使用说明</DialogTitle>
                <DialogDescription>
                  发布链路分为隔离业务库、人工发布审批、小程序同步三个环节，随时可以回滚。
                </DialogDescription>
              </DialogHeader>
              <ol className="space-y-3 text-[12.5px]">
                {PUBLISH_GUIDE.map((item, index) => (
                  <li key={item.title} className="flex gap-3">
                    <span className="bg-[#F1F5F9] text-[#1E3A5F] flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold">
                      {index + 1}
                    </span>
                    <div>
                      <p className="text-[13px] font-semibold">{item.title}</p>
                      <p className="text-slate-600 mt-0.5 leading-relaxed">{item.body}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </DialogContent>
          </Dialog>
        </>
      )}
    </AdminShell>
  );
}
