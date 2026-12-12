import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Clock3,
  GitBranch,
  History,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';

import { AdminLoginGate, AdminPageHeader, AdminShell, formatDateTime } from '../components/admin/AdminShell';
import { AgentCollabNetwork } from '../components/AgentCollabNetwork';
import { sanitizePublicCopy } from '../lib/publicCopy';
import {
  readLocalExperienceRules,
  subscribeExperienceUpdates,
  subscribeLocalExperienceRules,
  type LocalExperienceRule,
} from '../lib/opsExperienceBridge';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent } from '../components/ui/card';
import { researchApi } from '../services/researchApi';
import { canAccessOfficialScope, useSessionStore } from '../services/sessionStore';
import type {
  OperationsSummary,
  ResearchRunSummary,
} from '../types/research';
import type {
  NavigateOptions,
  WorkbenchRoute,
} from '../types/verification';

interface AgentObservabilityPageProps {
  initialConflictId?: string;
  initialRunId?: string;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const RUN_MODE_LABELS: Record<string, string> = {
  site_crawl: '官方站点巡检',
  keyword_search: '关键词搜索',
  hybrid: '混合采集',
};

const STOP_REASON_LABELS: Record<string, string> = {
  evidence_sufficient: '证据充分，提前结束核验',
  diminishing_returns: '连续无新增证据，自主早停',
  round_limit: '达到安全检索上限，结束核验移交人工',
  max_pages_reached: '达到网页采集上限，提前结束核验',
  budget_exhausted: '检索预算用尽，提前结束核验',
  step_limit: '达到步数上限，结束核验移交人工',
  ai_budget_exceeded: '模型预算用尽，结束核验移交人工',
  mock_schema_fallback: '模型返回异常，回退确定性初筛',
  retriage_replay: '复用网页缓存完成复核',
  completed: '本批次已完成核验',
  research_interrupted: '任务中断，保留已得证据',
  research_failed: '任务失败，保留已得证据',
};

function CompositionBar({
  segments,
}: {
  segments: Array<{ label: string; count: number; color: string }>;
}) {
  const total = segments.reduce((sum, item) => sum + item.count, 0);
  return (
    <div className="space-y-2">
      <div className="bg-muted flex h-2.5 overflow-hidden rounded-full">
        {segments.map((segment) => (
          <span
            key={segment.label}
            className={segment.color}
            style={{ width: total > 0 ? `${(segment.count / total) * 100}%` : '0%' }}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        {segments.map((segment) => (
          <span key={segment.label} className="inline-flex items-center gap-1.5">
            <span className={'size-2 rounded-full ' + segment.color} />
            <span className="text-slate-500">{segment.label}</span>
            <span className="font-medium tabular-nums">{segment.count}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function SummaryStat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="min-w-0 px-4 py-2.5">
      <p className="text-slate-500 truncate text-[12px] font-semibold">{label}</p>
      <p className="mt-0.5 truncate text-[20px] font-bold leading-tight tabular-nums text-[#0F172A]">{value}</p>
      <p className="text-slate-500 mt-0.5 truncate text-[12px]">{sub}</p>
    </div>
  );
}

export function AgentObservabilityPage({ onNavigate }: AgentObservabilityPageProps) {
  const { auth } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);

  const [runs, setRuns] = useState<ResearchRunSummary[]>([]);
  const [error, setError] = useState('');
  const [operations, setOperations] = useState<OperationsSummary | null>(null);
  const [operationsError, setOperationsError] = useState('');
  const [localRules, setLocalRules] = useState<LocalExperienceRule[]>(() => readLocalExperienceRules());

  useEffect(() => {
    if (!canRead) {
      setRuns([]);
      setError('');
      setOperations(null);
      setOperationsError('');
      return;
    }
    let active = true;
    setError('');
    researchApi.listResearchRuns(20).then(
      (runItems) => {
        if (active) setRuns(sanitizePublicCopy(runItems));
      },
      (err: Error) => {
        if (active) setError(err.message);
      },
    );
    return () => {
      active = false;
    };
  }, [canRead]);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    setOperationsError('');
    researchApi
      .getOperationsSummary()
      .then((value) => {
        if (active) setOperations(value);
      })
      .catch((err: Error) => {
        if (active) setOperationsError(err.message || '运营汇总暂时不可用。');
      });
    return () => {
      active = false;
    };
  }, [canRead]);

  useEffect(() => subscribeLocalExperienceRules(setLocalRules), []);

  useEffect(() => {
    if (!canRead) return undefined;
    return subscribeExperienceUpdates(() => {
      researchApi
        .getOperationsSummary()
        .then((value) => setOperations(value))
        .catch(() => {
          // Keep the last known telemetry when the backend is briefly unreachable.
        });
    });
  }, [canRead]);

  const experienceSummary = useMemo(() => {
    const summary = (operations as unknown as {
      experience_summary?: {
        confirmed_count?: number;
        pending_count?: number;
        revoked_count?: number;
        total_recalls?: number;
      };
    } | null)?.experience_summary;
    return summary ?? null;
  }, [operations]);
  const backendConfirmedCount = experienceSummary?.confirmed_count ?? 0;
  const totalRecallCount = experienceSummary?.total_recalls ?? 0;
  const localConfirmedCount = useMemo(
    () =>
      localRules.filter(
        (item) => item.status === 'confirmed' && item.syncState === 'local_workbench',
      ).length,
    [localRules],
  );
  const confirmedExperienceCount = backendConfirmedCount + localConfirmedCount;

  const benchmark = operations?.ab_benchmark ?? null;

  return (
    <AdminShell active="intelligence" onNavigate={onNavigate}>
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <div className="agent-center-surface">
          <AdminPageHeader
            eyebrow="03 · AI 智能运营中心"
            title="AI 在替你做什么，一眼看清"
            description="这里展示本工作区真实保存的发现、检索、核对与人工守门记录。页面只读，不会改写底库、审核结论或发布队列。"
            actions={
              <>
                <Badge variant="secondary">
                  <Sparkles className="size-3.5" />
                  {operations?.node_stats.trace_runs ?? 0} 次运行有完整轨迹
                </Badge>
                <a
                  href="#/admin/health"
                  className="text-[#1E3A5F] inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-[12.5px] font-medium hover:bg-[#F1F5F9]"
                >
                  <ShieldCheck className="size-4" /> 底库体检
                </a>
                <a
                  href="#/settings?tab=sources"
                  className="text-[#1E3A5F] inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-[12.5px] font-medium hover:bg-[#F1F5F9]"
                >
                  来源与设置
                </a>
              </>
            }
          />

          {error && (
            <div className="bg-[var(--pw-danger)] text-destructive mb-4 flex items-start gap-2 rounded-xl px-4 py-3 text-[13px]">
              <span>{error}</span>
            </div>
          )}
          {operationsError && (
            <div className="mb-4 rounded-xl bg-[var(--pw-amber-soft)] px-4 py-2.5 text-[12.5px] text-[var(--pw-amber)]">
              运营汇总暂时不可用：{operationsError}。经验学习与运行记录可能暂时不完整。
            </div>
          )}

          <Card className="border-slate-200 shadow-sm">
            <CardContent className="p-0">
              <div className="grid grid-cols-2 divide-border sm:grid-cols-3 lg:grid-cols-5 lg:divide-x">
                <SummaryStat
                  label="百科档案"
                  value={operations ? operations.kpis.total_pandas.toLocaleString() : '—'}
                  sub={
                    operations
                      ? `${operations.kpis.panda_versions.toLocaleString()} 个历史版本`
                      : '正在读取…'
                  }
                />
                <SummaryStat
                  label="信息采集"
                  value={operations ? operations.kpis.verified_pages.toLocaleString() : '—'}
                  sub={
                    operations
                      ? `已核验网页 · 已提取 ${operations.kpis.facts.toLocaleString()} 条事实`
                      : '正在读取…'
                  }
                />
                <SummaryStat
                  label="AI 执行"
                  value={operations ? operations.kpis.runs.toLocaleString() : '—'}
                  sub={
                    operations
                      ? `累计任务运行 · 模型调用 ${operations.kpis.ai_calls.toLocaleString()} 次`
                      : '正在读取…'
                  }
                />
                <div className="min-w-0 px-4 py-2.5">
                  <p className="text-slate-500 truncate text-[12px] font-semibold">
                    算力与预算
                  </p>
                  <p className="mt-0.5 truncate text-[20px] font-bold leading-tight tabular-nums text-[#0F172A]">
                    {operations ? `¥${operations.ai_usage.estimated_cost_cny.toFixed(2)}` : '—'}
                  </p>
                  <p className="text-slate-500 mt-0.5 truncate text-[12px]">
                    {operations
                      ? `本月 ${(
                          operations.ai_usage.prompt_tokens + operations.ai_usage.completion_tokens
                        ).toLocaleString()} Tokens`
                      : '正在读取…'}
                  </p>
                  {operations ? (
                    <div
                      className="bg-muted mt-1.5 h-1.5 w-full overflow-hidden rounded-full"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={
                        operations.ai_usage.utilization_percent !== null
                          ? Math.min(100, Math.max(0, Math.round(operations.ai_usage.utilization_percent)))
                          : undefined
                      }
                    >
                      <div
                        className="bg-primary h-full rounded-full"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.max(0, operations.ai_usage.utilization_percent ?? 0),
                          )}%`,
                        }}
                      />
                    </div>
                  ) : null}
                  <p className="text-slate-500 mt-1 truncate text-[12px]">
                    {operations
                      ? operations.ai_usage.utilization_percent !== null
                        ? `本月预算已用 ${operations.ai_usage.utilization_percent.toFixed(1)}%`
                        : '本月未设预算上限'
                      : '正在读取…'}
                  </p>
                </div>
                <SummaryStat
                  label="人工待办"
                  value={
                    operations
                      ? (
                          operations.kpis.pending_conflicts +
                          operations.publish_loop.counts.pending
                        ).toLocaleString()
                      : '—'
                  }
                  sub={
                    operations
                      ? `待审核 ${operations.kpis.pending_conflicts.toLocaleString()} · 待发布 ${operations.publish_loop.counts.pending.toLocaleString()}`
                      : '正在读取…'
                  }
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-slate-200 px-4 py-1.5 text-[12px]">
                <span className="text-slate-500 inline-flex items-center gap-1.5">
                  <Clock3 className="size-3.5" /> 最近一次采集
                </span>
                {operations?.latest_run ? (
                  <span className="text-slate-500 flex flex-wrap items-center gap-x-3">
                    <Badge variant={operations.latest_run.status === 'completed' ? 'secondary' : 'amber'}>
                      {operations.latest_run.status_label}
                    </Badge>
                    <span>{formatDateTime(operations.latest_run.created_at)}</span>
                    <span>
                      发现 {operations.latest_run.counts.discovered} 页 · 抓到{' '}
                      {operations.latest_run.counts.fetched} 页 · 提取{' '}
                      {operations.latest_run.counts.facts_extracted} 条事实
                    </span>
                    <span>
                      {(operations.latest_run.termination_reason &&
                        STOP_REASON_LABELS[operations.latest_run.termination_reason]) ||
                        operations.latest_run.stop_reason_label}
                    </span>
                  </span>
                ) : (
                  <a href="#/admin/collect" className="text-[#1E3A5F] font-medium hover:underline">
                    还没有采集记录，去发起第一次采集
                  </a>
                )}
              </div>
            </CardContent>
          </Card>

          <Card className="mt-3 border-slate-200 shadow-sm">
            <CardContent className="pt-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="flex items-center gap-1.5 text-[15px] font-semibold text-[#0F172A]">
                    <GitBranch className="text-[#1E3A5F] size-4" /> 全局多 Agent 协作架构
                  </h2>
                  <p className="text-slate-500 mt-0.5 text-[12px]">
                    程序直通、Agent 自主协作与人工反馈学习闭环。点击任一节点查看本工作区真实统计与执行日志。
                  </p>
                </div>
              </div>

              <div className="mt-4">
                <AgentCollabNetwork
                  operations={operations}
                  runs={runs}
                  localConfirmedCount={localConfirmedCount}
                  onNavigate={onNavigate}
                />
              </div>

            </CardContent>
          </Card>

          <div id="source-composition" className="mt-3 grid gap-3 scroll-mt-24 lg:grid-cols-2">
            <Card className="border-slate-200 shadow-sm">
              <CardContent className="pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                    <ShieldCheck className="text-[#1E3A5F] size-4" /> A/B 省钱对照
                  </h2>
                  <Badge variant={benchmark?.status === 'ready' ? 'secondary' : 'muted'}>
                    {benchmark?.status === 'ready' ? '真实基准' : '等待基准'}
                  </Badge>
                </div>
                {benchmark?.status === 'ready' && benchmark.comparison ? (
                  <div className="mt-3 space-y-3">
                    <div className="grid grid-cols-2 gap-2 text-[12px]">
                      <div className="bg-muted/70 rounded-lg px-3 py-2">
                        <p className="text-slate-500">基准组</p>
                        <p className="mt-1 font-semibold tabular-nums">
                          {benchmark.comparison.baseline_tokens?.toLocaleString() ?? '—'} tokens
                        </p>
                        <p className="text-slate-500">
                          ¥{benchmark.comparison.baseline_cost_cny?.toFixed(2) ?? '—'}
                          {benchmark.comparison.baseline_calls != null
                            ? ` · ${benchmark.comparison.baseline_calls.toLocaleString()} 次调用`
                            : ''}
                        </p>
                      </div>
                      <div className="bg-secondary rounded-lg px-3 py-2">
                        <p className="text-secondary-foreground">优化后</p>
                        <p className="mt-1 font-semibold tabular-nums">
                          {benchmark.comparison.optimized_tokens?.toLocaleString() ?? '—'} tokens
                        </p>
                        <p className="text-slate-500">
                          ¥{benchmark.comparison.optimized_cost_cny?.toFixed(2) ?? '—'}
                          {benchmark.comparison.optimized_calls != null
                            ? ` · ${benchmark.comparison.optimized_calls.toLocaleString()} 次调用`
                            : ''}
                        </p>
                      </div>
                    </div>
                    <p className="text-[12px]">
                      节省：
                      <strong className="text-[#1E3A5F]">
                        {benchmark.comparison.token_savings_percent !== null
                          ? `${benchmark.comparison.token_savings_percent.toFixed(1)}% tokens`
                          : 'token 节省待补'}
                      </strong>
                      {benchmark.comparison.cost_savings_percent !== null && (
                        <>
                          {' · '}
                          <strong className="text-[#1E3A5F]">
                            {benchmark.comparison.cost_savings_percent.toFixed(1)}% 费用
                          </strong>
                        </>
                      )}
                      {benchmark.comparison.call_savings_percent != null && (
                        <>
                          {' · '}
                          <strong className="text-[#1E3A5F]">
                            {benchmark.comparison.call_savings_percent.toFixed(1)}% 调用
                          </strong>
                        </>
                      )}
                    </p>
                    <p className="text-slate-500 text-[12px]">
                      {benchmark.comparison.measured_at
                        ? `测量于 ${formatDateTime(benchmark.comparison.measured_at)}`
                        : '测量时间未记录'}
                      {benchmark.comparison.sample_size ? ` · 样本 ${benchmark.comparison.sample_size} 条` : ''}
                      {benchmark.source ? ` · 来源 ${benchmark.source.split(/[\\\\/]/).pop()}` : ''}
                    </p>
                  </div>
                ) : (
                  <div className="mt-3 space-y-2">
                    <p className="text-[12.5px] leading-relaxed">
                      {benchmark?.note ?? '还没有可核验的 A/B 基准文件，暂不展示任何节省比例。'}
                    </p>
                    <p className="text-slate-500 text-[12px] leading-relaxed">
                      系统只在读取到真实基准文件后计算节省；没有数据时保持空白，不虚构收益。
                    </p>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card className="border-slate-200 shadow-sm">
              <CardContent className="pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                    <GitBranch className="text-[#1E3A5F] size-4" /> 来源与证据构成
                  </h2>
                  <span className="text-slate-500 text-[12px]">
                    关注来源 {operations?.source_authority.watched_total ?? '—'} 个
                  </span>
                </div>
                <div className="mt-3 space-y-4">
                  <div>
                    <p className="text-slate-500 mb-1.5 text-[12px]">关注来源构成</p>
                    <CompositionBar
                      segments={[
                        {
                          label: '官方来源',
                          count: operations?.source_authority.watched.A_official ?? 0,
                          color: 'bg-[#1E3A5F]',
                        },
                        {
                          label: '媒体来源',
                          count: operations?.source_authority.watched.B_media ?? 0,
                          color: 'bg-[#B45309]',
                        },
                        {
                          label: '社区来源',
                          count: operations?.source_authority.watched.C_community ?? 0,
                          color: 'bg-[#94A3B8]',
                        },
                      ]}
                    />
                  </div>
                  <div>
                    <p className="text-slate-500 mb-1.5 text-[12px]">已提取事实构成</p>
                    <CompositionBar
                      segments={[
                        {
                          label: '已验证原文',
                          count: operations?.source_authority.facts.A_verified ?? 0,
                          color: 'bg-[#1E3A5F]',
                        },
                        {
                          label: '推断补全',
                          count: operations?.source_authority.facts.B_inferred ?? 0,
                          color: 'bg-[#B45309]',
                        },
                        {
                          label: '待核实',
                          count: operations?.source_authority.facts.C_unverified ?? 0,
                          color: 'bg-[#94A3B8]',
                        },
                      ]}
                    />
                  </div>
                  {operations?.source_authority.officials.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {operations.source_authority.officials.slice(0, 4).map((official) => (
                        <span
                          key={official.domain}
                          className="border-slate-200 bg-muted/60 rounded-full border px-2.5 py-1 text-[12px]"
                        >
                          {official.name}
                          <span className="text-slate-500 ml-1">{official.domain}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          </div>

          <Card className="mt-3 border-slate-200 shadow-sm">
            <CardContent className="pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                  <History className="text-[#1E3A5F] size-4" /> 从审核到小程序的发布闭环
                </h2>
                <a href="#/history" className="text-[#1E3A5F] text-[12px] font-medium hover:underline">
                  查看发布历史与回滚
                </a>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
                <span className="bg-muted rounded-lg px-3 py-1.5">
                  待确认 <strong className="tabular-nums">{operations?.publish_loop.counts.pending ?? 0}</strong>
                </span>
                <ArrowRight className="text-slate-500 size-3.5" />
                <span className="bg-secondary text-secondary-foreground rounded-lg px-3 py-1.5">
                  已批准 <strong className="tabular-nums">{operations?.publish_loop.counts.approved ?? 0}</strong>
                </span>
                <ArrowRight className="text-slate-500 size-3.5" />
                <span className="rounded-lg border border-slate-200 px-3 py-1.5">小程序读取已批准内容</span>
                <ArrowRight className="text-slate-500 size-3.5" />
                <a href="#/history" className="text-[#1E3A5F] rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-accent">
                  需要时可回滚
                </a>
              </div>
              <p className="text-slate-500 mt-2 text-[12px]">
                批准只代表同意这次修改；小程序同步与回滚都在历史记录中留痕，不会在这里自动上线。
              </p>
            </CardContent>
          </Card>

          <Card className="mt-3 border-slate-200 shadow-sm">
            <CardContent className="pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                  <Sparkles className="text-[#1E3A5F] size-4" /> 经验学习与检索策略优化闭环
                </h2>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    window.location.hash = '#/settings?tab=experiences';
                  }}
                >
                  管理审核经验 <ArrowRight className="size-3.5" />
                </Button>
              </div>
              <div className="mt-3 grid gap-3 lg:grid-cols-[230px_1fr]">
                <div className="border-slate-200 bg-muted/40 rounded-xl border px-3.5 py-3">
                  <p className="text-slate-500 text-[12px]">已确认经验</p>
                  <p className="text-[#0F172A] mt-0.5 text-[22px] font-semibold tabular-nums">
                    {confirmedExperienceCount} 条
                  </p>
                  <p className="text-slate-500 mt-1 text-[12px]">
                    已入后端策略库 {backendConfirmedCount} 条 · 未同步本地 {localConfirmedCount} 条
                  </p>
                  <p className="text-slate-500 mt-1 text-[12px]">
                    累计按需召回 {totalRecallCount} 次
                  </p>
                </div>
                <div className="border-slate-200 rounded-xl border px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-1">
                    {['运行真实检索任务', '记录检索效果', '分析失败原因', '优化检索策略'].map(
                      (label, index) => (
                        <span key={label} className="inline-flex items-center gap-1">
                          <span className="border-slate-200 bg-white rounded-md border px-2 py-0.5 text-[12px]">
                            {label}
                          </span>
                          {index < 3 && <ArrowRight className="text-slate-500 size-3" />}
                        </span>
                      ),
                    )}
                    <span className="text-slate-500 inline-flex items-center gap-1 text-[12px]">
                      <RotateCcw className="size-3" /> 重新对照实验
                    </span>
                  </div>
                  <p className="text-[#1E3A5F] mt-2 flex items-center justify-center gap-1 text-[12px] font-medium">
                    <RotateCcw className="size-3" /> 检索策略优化 · 质量优先 · 成本次之
                  </p>
                  <p className="text-slate-500 mt-1 text-[12px] leading-relaxed">
                    每轮真实检索后记录效果并分析失败原因；策略调整需在后续任务重新对照验证，不凭单次结果夸大收益。
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="mt-3 border-slate-200 shadow-sm">
            <CardContent className="pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                  <Clock3 className="text-[#1E3A5F] size-4" /> 最近采集运行
                </h2>
                <a
                  href="#/admin/collect"
                  className="text-[#1E3A5F] text-[12px] font-medium hover:underline"
                >
                  采集实时工作日志 →
                </a>
              </div>
              {runs.length ? (
                <div className="mt-3 w-full max-w-full overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left text-[12px]">
                    <thead className="text-slate-500 bg-muted/40">
                      <tr>
                        {['时间', '任务', '状态', '网页 / 事实', '结束核验'].map((label) => (
                          <th key={label} scope="col" className="px-3 py-2 font-medium">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {runs.slice(0, 5).map((run) => {
                        const runLabel =
                          run.panda_name || run.query || RUN_MODE_LABELS[run.mode] || '定向采集任务';
                        const runReason =
                          run.stop_reason || run.agent_trace?.termination_reason || '';
                        return (
                          <tr key={run.id} className="hover:bg-accent/40">
                            <td className="text-slate-500 px-3 py-2 whitespace-nowrap">
                              {formatDateTime(run.created_at)}
                            </td>
                            <td className="px-3 py-2">
                              <span className="font-medium">{runLabel}</span>
                              <span className="text-slate-500 ml-1.5 text-[12px]">
                                {RUN_MODE_LABELS[run.mode] ?? run.mode}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={
                                  run.status === 'completed'
                                    ? 'text-[#1E3A5F]'
                                    : 'text-[var(--pw-amber)]'
                                }
                              >
                                {run.status === 'completed' ? '已完成' : '运行失败'}
                              </span>
                            </td>
                            <td className="text-slate-500 px-3 py-2 tabular-nums whitespace-nowrap">
                              {run.counts.fetched} / {run.counts.facts_extracted}
                            </td>
                            <td className="text-slate-500 px-3 py-2">
                              {STOP_REASON_LABELS[runReason] ?? (runReason || '正常完成')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="bg-muted/50 mt-3 rounded-xl border border-slate-200 px-4 py-5 text-center text-[12.5px]">
                  <p className="font-medium">还没有可展示的采集运行记录。</p>
                  <p className="text-slate-500 mt-1">
                    发起一次主动采集后，运行状态、网页与事实统计会出现在这里。
                  </p>
                  <Button className="mt-3" variant="outline" asChild>
                    <a href="#/admin/collect">去发起采集</a>
                  </Button>
                </div>
              )}
              <p className="text-slate-500 mt-2 text-[12px]">
                运行明细、耗时与结束原因以采集页实时工作日志为准。
              </p>
            </CardContent>
          </Card>
        </div>
      )}
    </AdminShell>
  );
}
