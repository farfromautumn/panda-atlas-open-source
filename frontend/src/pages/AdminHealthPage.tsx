import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  Copy,
  Database,
  HeartPulse,
  Link2,
  MapPin,
  RefreshCw,
  Users,
} from 'lucide-react';

import {
  AdminLoginGate,
  AdminPageHeader,
  AdminShell,
  formatDateTime,
} from '@/components/admin/AdminShell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { researchApi } from '@/services/researchApi';
import { canAccessOfficialScope, useSessionStore } from '@/services/sessionStore';
import type { DbHealthMember, DbHealthReport } from '@/types/research';

function memberMeta(member: DbHealthMember): string[] {
  const parts: string[] = [];
  if (member.gender) parts.push(member.gender);
  if (member.birth_date) parts.push(`出生 ${member.birth_date}`);
  parts.push(member.current_location || '现居地未记录');
  parts.push(member.die_time ? `已故 ${member.die_time}` : '去世日期未记载');
  return parts;
}

// The backend now returns richer duplicate-member detail than the shared type models.
type HealthMemberDetail = DbHealthMember & {
  studbook_id?: string | null;
  birth_place?: string | null;
  version?: number;
  summary_length?: number;
  summary_preview?: string;
};

function legacyTail(member: HealthMemberDetail): { full: string; tail: string } {
  const legacy = member.legacy_panda_id == null ? '' : String(member.legacy_panda_id).trim();
  const source = legacy || String(member.id ?? '');
  return { full: source, tail: source.slice(-8) };
}

function memberArchiveHref(member: HealthMemberDetail): string {
  const legacy = member.legacy_panda_id == null ? '' : String(member.legacy_panda_id).trim();
  if (legacy) return `#/panda/${encodeURIComponent(legacy)}`;
  return `#/archive?panda=${encodeURIComponent(String(member.id ?? ''))}`;
}

export function AdminHealthPage() {
  const { auth } = useSessionStore();
  const canRead = canAccessOfficialScope(auth.user);
  const [report, setReport] = useState<DbHealthReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [duplicateLimit, setDuplicateLimit] = useState(20);

  const load = () => {
    if (!canRead) {
      setReport(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    researchApi
      .getDbHealth()
      .then((value) => setReport(value))
      .catch((err: Error) => setError(err.message || '底库体检暂时失败，请稍后重试。'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRead]);

  const duplicateGroups = report?.duplicate_studbook_groups ?? [];

  const kpis = report
    ? [
        {
          key: 'total',
          label: '档案总数',
          value: report.total_pandas,
          hint: `在世记录 ${report.alive_count} · 已故 ${report.deceased_count}`,
          tone: 'neutral' as const,
        },
        {
          key: 'duplicates',
          label: '谱系号重号',
          value: report.duplicate_studbook_group_count,
          hint: `涉及 ${report.duplicate_studbook_row_count} 条档案`,
          tone: report.duplicate_studbook_group_count > 0 ? ('danger' as const) : ('ok' as const),
        },
        {
          key: 'links',
          label: '亲属指向缺失',
          value: report.dangling_parent_count,
          hint: '父母编号在底库中找不到对应档案',
          tone: report.dangling_parent_count > 0 ? ('amber' as const) : ('ok' as const),
        },
        {
          key: 'location',
          label: '缺少现居地',
          value: report.missing_location_count,
          hint: '可在档案编辑中补齐',
          tone: report.missing_location_count > 0 ? ('amber' as const) : ('ok' as const),
        },
        {
          key: 'death',
          label: '去世信息不一致',
          value: report.death_text_mismatches.total,
          hint: '简介提到去世，但日期为空',
          tone: report.death_text_mismatches.total > 0 ? ('danger' as const) : ('ok' as const),
        },
        {
          key: 'birth',
          label: '出生日期异常',
          value: report.birth_date_anomalies.total,
          hint: '日期格式或早晚关系不合理',
          tone: report.birth_date_anomalies.total > 0 ? ('danger' as const) : ('ok' as const),
        },
      ]
    : [];

  return (
    <AdminShell active="health">
      {!canRead ? (
        <AdminLoginGate />
      ) : (
        <>
          <AdminPageHeader
            eyebrow="机构底库体检"
            title="先看看底库哪里需要收拾"
            description="体检查看的是机构自己的档案数据，不调用 AI，也不会改动任何记录。"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                {report && (
                  <Badge variant="muted">
                    {formatDateTime(report.generated_at)} · 耗时 {report.scan_ms} 毫秒
                  </Badge>
                )}
                <Button variant="outline" size="sm" onClick={load} disabled={loading}>
                  <RefreshCw className={loading ? 'animate-spin' : ''} /> 重新体检
                </Button>
              </div>
            }
          />

          <div className="bg-[#F8FAFC] text-[#0F172A] mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-200 px-4 py-2.5 text-[12.5px]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <HeartPulse className="size-4" /> 零 AI 算力 · ¥{(report?.ai_cost_cny ?? 0).toFixed(2)}
            </span>
            <span className="opacity-80">全部检查由固定规则完成，数字可复核。</span>
          </div>

          {error && (
            <div className="bg-[var(--pw-danger)] text-destructive mb-4 flex items-start gap-2 rounded-xl px-4 py-3 text-[13px]">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {loading && !report ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 6 }).map((_, index) => (
                <Skeleton key={index} className="h-28 rounded-2xl" />
              ))}
            </div>
          ) : report && !report.available ? (
            <Card className="border-slate-200 shadow-sm">
              <CardContent className="text-slate-500 py-12 text-center text-[13px]">
                暂时无法读取底库数据，请确认工作区已经初始化后重试。
              </CardContent>
            </Card>
          ) : report ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {kpis.map((item) => (
                  <Card
                    key={item.key}
                    className={
                      'border-slate-200 shadow-sm ' +
                      (item.tone === 'danger'
                        ? 'border-l-4 border-l-[var(--destructive)]'
                        : item.tone === 'amber'
                          ? 'border-l-4 border-l-[var(--pw-amber)]'
                          : '')
                    }
                  >
                    <CardContent className="pt-1">
                      <p className="text-slate-500 flex items-center gap-1.5 text-[12px]">
                        {item.key === 'total' && <Database className="size-3.5" />}
                        {item.key === 'duplicates' && <Copy className="size-3.5" />}
                        {item.key === 'links' && <Link2 className="size-3.5" />}
                        {item.key === 'location' && <MapPin className="size-3.5" />}
                        {item.key === 'death' && <Users className="size-3.5" />}
                        {item.key === 'birth' && <Activity className="size-3.5" />}
                        {item.label}
                      </p>
                      <p className="mt-1.5 text-[28px] font-bold leading-none text-[#0F172A] tabular-nums">
                        {item.value}
                      </p>
                      <p className="text-slate-500 mt-1.5 text-[12px]">{item.hint}</p>
                    </CardContent>
                  </Card>
                ))}
              </div>

              <Tabs defaultValue="duplicates" className="mt-6">
                <TabsList className="flex h-auto max-w-full flex-wrap justify-start gap-1 rounded-xl">
                  <TabsTrigger value="duplicates">谱系号重号（{report.duplicate_studbook_group_count}）</TabsTrigger>
                  <TabsTrigger value="links">亲属指向缺失（{report.dangling_parent_count}）</TabsTrigger>
                  <TabsTrigger value="missing">缺少现居地（{report.missing_location_count}）</TabsTrigger>
                  <TabsTrigger value="death">去世信息不一致（{report.death_text_mismatches.total}）</TabsTrigger>
                  <TabsTrigger value="birth">出生日期异常（{report.birth_date_anomalies.total}）</TabsTrigger>
                </TabsList>

                <TabsContent value="duplicates" className="space-y-2.5">
                  {duplicateGroups.length === 0 ? (
                    <Card className="border-slate-200 shadow-sm">
                      <CardContent className="text-slate-500 py-10 text-center text-[13px]">
                        没有发现谱系号重号，底库很干净。
                      </CardContent>
                    </Card>
                  ) : (
                    <>
                      {duplicateGroups.slice(0, duplicateLimit).map((group) => {
                        const expanded = Boolean(expandedGroups[group.studbook_id]);
                        return (
                          <Card key={group.studbook_id} className="border-slate-200 shadow-sm">
                            <button
                              type="button"
                              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                              onClick={() =>
                                setExpandedGroups((previous) => ({
                                  ...previous,
                                  [group.studbook_id]: !previous[group.studbook_id],
                                }))
                              }
                              aria-expanded={expanded}
                            >
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-[13.5px] font-semibold">
                                  谱系号 {group.studbook_id}
                                </span>
                                <Badge variant="danger">{group.count} 条档案共用</Badge>
                              </span>
                              <ChevronDown
                                className={
                                  'text-slate-500 size-4 shrink-0 transition-transform ' +
                                  (expanded ? 'rotate-180' : '')
                                }
                              />
                            </button>
                            {expanded && (
                              <div className="grid gap-2 border-t border-slate-200 p-3 sm:grid-cols-2">
                                {group.members.map((rawMember) => {
                                  const member = rawMember as HealthMemberDetail;
                                  const { full, tail } = legacyTail(member);
                                  return (
                                    <div
                                      key={member.id}
                                      data-health-member
                                      data-legacy-tail={tail}
                                      className="bg-muted/60 rounded-xl border border-slate-200 px-3.5 py-3"
                                    >
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-[13px] font-medium">
                                          {member.name || '未命名个体'}
                                        </span>
                                        <span
                                          title={full}
                                          className="font-mono text-[12px] px-1.5 py-0.5 rounded-[4px] border border-slate-200 bg-white text-[#475569]"
                                        >
                                          原库编号 …{tail}
                                        </span>
                                        <Badge variant="outline" className="font-mono text-[12px]">
                                          v{member.version ?? 1}
                                        </Badge>
                                      </div>
                                      <p className="text-slate-500 mt-1 text-[12px] leading-relaxed">
                                        {memberMeta(member).join(' · ')}
                                      </p>
                                      <p
                                        data-summary-preview
                                        className="text-slate-500 mt-1 text-[12px] leading-relaxed"
                                      >
                                        简介（{member.summary_length ?? 0} 字）：
                                        {member.summary_preview || '暂无简介'}
                                      </p>
                                      <a
                                        href={memberArchiveHref(member)}
                                        className="text-primary mt-1.5 inline-flex items-center gap-1 text-[12px] font-medium hover:underline"
                                      >
                                        查看档案 <ArrowRight className="size-3.5" />
                                      </a>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </Card>
                        );
                      })}
                      {duplicateGroups.length > duplicateLimit && (
                        <Button
                          variant="outline"
                          className="w-full"
                          onClick={() => setDuplicateLimit((previous) => previous + 30)}
                        >
                          显示更多重号组（已显示 {Math.min(duplicateLimit, duplicateGroups.length)} /{' '}
                          {duplicateGroups.length}）
                        </Button>
                      )}
                    </>
                  )}
                </TabsContent>

                <TabsContent value="links" className="space-y-2.5">
                  {report.dangling_parent_links.length === 0 ? (
                    <Card className="border-slate-200 shadow-sm">
                      <CardContent className="text-slate-500 py-10 text-center text-[13px]">
                        所有父母指向都能在底库中找到对应档案。
                      </CardContent>
                    </Card>
                  ) : (
                    report.dangling_parent_links.map((link) => (
                      <Card key={`${link.id}-${link.parent_type}`} className="border-slate-200 shadow-sm">
                        <CardContent className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[13px]">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold">{link.name || '未命名个体'}</span>
                            {link.studbook_id && (
                              <Badge variant="outline" className="font-mono text-[12px]">
                                谱系号 {link.studbook_id}
                              </Badge>
                            )}
                            <span className="text-slate-500">
                              的{link.parent_type === 'father' ? '父亲' : '母亲'}编号在底库中不存在
                            </span>
                          </span>
                          <span className="text-slate-500 font-mono text-[12px]">
                            指向 {link.parent_legacy_id}
                          </span>
                        </CardContent>
                      </Card>
                    ))
                  )}
                </TabsContent>

                <TabsContent value="missing">
                  <Card className="border-slate-200 shadow-sm">
                    <CardContent className="py-8 text-center">
                      <p className="text-[24px] font-bold tabular-nums">{report.missing_location_count}</p>
                      <p className="text-slate-500 mt-1 text-[13px]">
                        条档案还没有填写现居场馆或地点。可以在熊猫档案中逐条补齐。
                      </p>
                      <Button variant="outline" className="mt-4" asChild>
                        <a href="#/archive">打开熊猫档案</a>
                      </Button>
                    </CardContent>
                  </Card>
                </TabsContent>

                <TabsContent value="death" className="space-y-2.5">
                  {report.death_text_mismatches.preview.length === 0 ? (
                    <Card className="border-slate-200 shadow-sm">
                      <CardContent className="text-slate-500 py-10 text-center text-[13px]">
                        没有发现简介提到去世、但日期为空的情况。
                      </CardContent>
                    </Card>
                  ) : (
                    report.death_text_mismatches.preview.map((item) => (
                      <Card key={item.id} className="border-slate-200 shadow-sm">
                        <CardContent className="pt-1">
                          <p className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                            {item.name || '未命名个体'}
                            {item.studbook_id && (
                              <Badge variant="outline" className="font-mono text-[12px]">
                                谱系号 {item.studbook_id}
                              </Badge>
                            )}
                            <Badge variant="amber">简介提到“{item.keyword}”</Badge>
                          </p>
                          <p className="text-slate-500 mt-1.5 text-[12px] leading-relaxed">
                            {item.summary_excerpt}
                          </p>
                        </CardContent>
                      </Card>
                    ))
                  )}
                  {report.death_text_mismatches.total > report.death_text_mismatches.preview.length && (
                    <p className="text-slate-500 text-center text-[12px]">
                      仅展示前 {report.death_text_mismatches.preview.length} 条，共{' '}
                      {report.death_text_mismatches.total} 条待核对。
                    </p>
                  )}
                </TabsContent>

                <TabsContent value="birth" className="space-y-2.5">
                  {report.birth_date_anomalies.items.length === 0 ? (
                    <Card className="border-slate-200 shadow-sm">
                      <CardContent className="text-slate-500 py-10 text-center text-[13px]">
                        没有发现明显的出生日期异常。
                      </CardContent>
                    </Card>
                  ) : (
                    report.birth_date_anomalies.items.map((item) => (
                      <Card key={item.id} className="border-slate-200 shadow-sm">
                        <CardContent className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <div>
                            <p className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                              {item.name || '未命名个体'}
                              {item.studbook_id && (
                                <Badge variant="outline" className="font-mono text-[12px]">
                                  谱系号 {item.studbook_id}
                                </Badge>
                              )}
                            </p>
                            <p className="text-slate-500 mt-1 text-[12px]">{item.detail}</p>
                          </div>
                          <div className="text-right text-[12px] text-slate-500">
                            <p>出生：{item.birth_date || '空'}</p>
                            <p>去世：{item.die_time || '空'}</p>
                          </div>
                        </CardContent>
                      </Card>
                    ))
                  )}
                </TabsContent>
              </Tabs>
            </>
          ) : null}
        </>
      )}
    </AdminShell>
  );
}
