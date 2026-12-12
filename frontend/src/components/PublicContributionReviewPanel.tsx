import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BadgeCheck,
  CircleAlert,
  ClipboardList,
  RefreshCw,
  ShieldCheck,
  Undo2,
} from 'lucide-react';

import { getApiBaseUrl } from '@/services/config';
import {
  canReadAdminQueues,
  canWriteReviewActions,
  hasDemoFullWriteAccess,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '@/services/sessionStore';

/**
 * 公益计划 · 公众共建投稿审核面板（独立组件）。
 *
 * 由工作台管理员/审核员挂载即可使用，不依赖任何页面级布局；数据来自
 * `GET /api/v1/admin/contributions` 与
 * `POST /api/v1/admin/contributions/{id}/review`。
 */

type StatusFilter = 'pending' | 'approved' | 'rejected' | 'all';

interface AdminContribution {
  id: string;
  kind: string;
  kind_label: string;
  panda_id: string | null;
  panda_name: string;
  title: string;
  content: string;
  source_clue: string;
  contributor_name: string;
  region_tag: string;
  status: 'pending' | 'approved' | 'rejected';
  review_note: string;
  reviewer: string;
  created_at: string;
  reviewed_at: string | null;
}

interface AdminContributionResponse {
  stats: { pending: number; approved: number; rejected: number; total: number };
  status: StatusFilter;
  items: AdminContribution[];
}

class AdminApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const API_BASE = getApiBaseUrl();

const FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'pending', label: '待审核' },
  { value: 'approved', label: '已批准' },
  { value: 'rejected', label: '已退回' },
  { value: 'all', label: '全部' },
];

const KIND_STYLES: Record<string, string> = {
  supplement: 'bg-slate-100 text-slate-700',
  correction: 'bg-amber-50 text-amber-800',
  village_clue: 'bg-emerald-50 text-emerald-800',
  volunteer_claim: 'bg-sky-50 text-sky-800',
  follow_note: 'bg-violet-50 text-violet-800',
};

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  approved: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  rejected: 'bg-rose-50 text-rose-700 border-rose-200',
};

const STATUS_LABELS: Record<string, string> = {
  pending: '待审核',
  approved: '已批准公开',
  rejected: '已退回',
};

async function requestAdmin<T>(path: string, token: string | null, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  // 云端全量体验以服务端演示管理员会话放行，没有 accessToken 时不发送 Authorization 头，
  // 避免发出非法的 `Bearer null`。
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      signal,
      headers,
    });
  } catch {
    throw new AdminApiError(0, '无法连接后台服务，请确认服务已启动。');
  }
  if (!response.ok) {
    let detail = `请求失败（${response.status}）`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === 'string') detail = payload.detail;
    } catch {
      /* 忽略非 JSON 错误体 */
    }
    throw new AdminApiError(response.status, detail);
  }
  return (await response.json()) as T;
}

async function submitReview(
  id: string,
  token: string | null,
  decision: 'approve' | 'reject',
  note: string,
): Promise<AdminContribution> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/api/v1/admin/contributions/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision, review_note: note }),
    });
  } catch {
    throw new AdminApiError(0, '无法连接后台服务，请稍后重试。');
  }
  if (!response.ok) {
    let detail = `审核失败（${response.status}）`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === 'string') detail = payload.detail;
    } catch {
      /* 忽略非 JSON 错误体 */
    }
    throw new AdminApiError(response.status, detail);
  }
  return (await response.json()) as AdminContribution;
}

function formatMoment(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString('zh-CN', { hour12: false });
}

export interface PublicContributionReviewPanelProps {
  /** 额外容器类名，方便嵌入不同页面宽度。 */
  className?: string;
  /** 初始筛选状态，默认聚焦待审核。 */
  defaultStatus?: StatusFilter;
}

export function PublicContributionReviewPanel({
  className,
  defaultStatus = 'pending',
}: PublicContributionReviewPanelProps) {
  const [filter, setFilter] = useState<StatusFilter>(defaultStatus);
  const [data, setData] = useState<AdminContributionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionId, setActionId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [toast, setToast] = useState('');
  const [refresh, setRefresh] = useState(0);

  const session = useSessionStore();
  const token = session.auth.accessToken;
  const viewerOnly = Boolean(session.health?.mirrorReadOnly) || isViewerRole(session.auth.user);
  const canRead = canReadAdminQueues(session.auth.user, session.health, token);
  const canWrite = token
    ? canWriteReviewActions(session.auth.user) && !viewerOnly
    : hasDemoFullWriteAccess(session.auth.user, session.health);

  const load = useCallback(async (nextFilter: StatusFilter, signal?: AbortSignal) => {
    const accessToken = sessionStore.getSnapshot().auth.accessToken;
    if (!canRead) {
      setData(null);
      setError('');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const response = await requestAdmin<AdminContributionResponse>(
        `/api/v1/admin/contributions?status=${nextFilter}`,
        accessToken,
        signal,
      );
      if (signal?.aborted) return;
      setData(response);
    } catch (failure) {
      if (signal?.aborted) return;
      if (failure instanceof AdminApiError && failure.status === 401) {
        setError('登录状态已失效，请重新登录工作台后刷新本面板。');
      } else {
        setError(failure instanceof Error ? failure.message : '无法加载共建投稿。');
      }
      setData(null);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    const controller = new AbortController();
    void load(filter, controller.signal);
    return () => controller.abort();
  }, [filter, load, token, canRead, refresh]);

  const stats = data?.stats;
  const items = useMemo(() => data?.items ?? [], [data]);

  const review = async (item: AdminContribution, decision: 'approve' | 'reject') => {
    if (!canWrite) {
      setError('当前身份为只读访问，无法审核公众投稿。');
      return;
    }
    const accessToken = sessionStore.getSnapshot().auth.accessToken;
    setActionId(item.id);
    setToast('');
    try {
      const updated = await submitReview(item.id, accessToken, decision, (notes[item.id] ?? '').trim());
      setToast(
        decision === 'approve'
          ? `已批准《${updated.title}》，将出现在公开共建墙。`
          : `已退回《${updated.title}》，不会公开。`,
      );
      setNotes((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      setRefresh((previous) => previous + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '审核失败，请稍后重试。');
    } finally {
      setActionId(null);
    }
  };

  return (
    <section
      className={
        'w-full min-w-0 max-w-full rounded-2xl border border-slate-200 bg-white p-4 text-[#0F172A] shadow-[0_18px_40px_-34px_rgba(15,23,42,0.35)] sm:p-5 ' +
        (className ?? '')
      }
      aria-labelledby="public-contribution-review-title"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#1E3A5F]">
            公益计划 · 共建审核
          </p>
          <h2
            id="public-contribution-review-title"
            className="mt-1 flex items-center gap-2 text-[15px] font-bold text-[#0F172A]"
          >
            <ClipboardList className="size-4 text-[#1E3A5F]" aria-hidden="true" />
            公众共建投稿
          </h2>
          <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
            批准后才会进入公开共建墙；退回的条目保留审核记录，不对外展示。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {stats && (
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-800">
                待审 {stats.pending}
              </span>
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-emerald-800">
                公开 {stats.approved}
              </span>
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-slate-600">
                退回 {stats.rejected}
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => void load(filter)}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-[#1E3A5F] transition-colors hover:border-[#1E3A5F] hover:bg-slate-50 disabled:opacity-60"
            disabled={loading}
          >
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
            刷新
          </button>
        </div>
      </header>

      <div className="mt-4 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="按审核状态筛选">
        {FILTERS.map((option) => {
          const active = option.value === filter;
          return (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(option.value)}
              className={
                'rounded-full border px-3 py-1.5 text-[11.5px] font-semibold transition-colors ' +
                (active
                  ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white'
                  : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-[#0F172A]')
              }
            >
              {option.label}
              {stats && option.value !== 'all' && (
                <span className="ml-1.5 opacity-70">{stats[option.value]}</span>
              )}
            </button>
          );
        })}
      </div>

      {toast && (
        <div
          role="status"
          className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-emerald-900"
        >
          <BadgeCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {toast}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-rose-800"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {error}
        </div>
      )}

      {!canRead && (
        <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center">
          <ShieldCheck className="mx-auto size-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-[12.5px] font-semibold text-[#0F172A]">需要审核权限</p>
          <p className="mt-1 text-[11.5px] text-slate-500">
            请使用管理员或审核员账号登录工作台后再查看公众投稿。
          </p>
        </div>
      )}

      {canRead && loading && items.length === 0 && (
        <div className="mt-4 space-y-2.5" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="animate-pulse rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="h-3 w-1/3 rounded bg-slate-200" />
              <div className="mt-2 h-3 w-4/5 rounded bg-slate-200" />
              <div className="mt-2 h-3 w-2/3 rounded bg-slate-200" />
            </div>
          ))}
        </div>
      )}

      {canRead && !loading && items.length === 0 && !error && (
        <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-9 text-center">
          <ClipboardList className="mx-auto size-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-[12.5px] font-semibold text-[#0F172A]">
            {filter === 'pending' ? '当前没有待审核的公众投稿' : '该状态下暂无条目'}
          </p>
          <p className="mt-1 text-[11.5px] text-slate-500">
            新投稿会先进入待审核队列，批准后才对公众可见。
          </p>
        </div>
      )}

      {items.length > 0 && (
        <ul className="mt-4 space-y-2.5">
          {items.map((item) => {
            const busy = actionId === item.id;
            return (
              <li key={item.id} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={
                      'rounded-full px-2 py-0.5 text-xs font-bold tracking-wide ' +
                      (KIND_STYLES[item.kind] ?? 'bg-slate-100 text-slate-700')
                    }
                  >
                    {item.kind_label}
                  </span>
                  <span
                    className={
                      'rounded-full border px-2 py-0.5 text-xs font-semibold ' +
                      (STATUS_STYLES[item.status] ?? 'border-slate-200 bg-slate-50 text-slate-600')
                    }
                  >
                    {STATUS_LABELS[item.status] ?? item.status}
                  </span>
                  {item.panda_id && (
                    <a
                      href={`#/panda/${encodeURIComponent(item.panda_id)}`}
                      className="text-xs font-semibold text-[#1E3A5F] underline-offset-2 hover:underline"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {item.panda_name || item.panda_id}
                    </a>
                  )}
                  <span className="ml-auto font-mono text-xs text-slate-400">
                    {formatMoment(item.created_at)}
                  </span>
                </div>

                <h3 className="mt-2 text-[13.5px] font-bold leading-snug text-[#0F172A]">{item.title}</h3>
                <p className="mt-1 whitespace-pre-wrap text-[12px] leading-6 text-slate-600">
                  {item.content}
                </p>

                <dl className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                  <div className="flex gap-1">
                    <dt>提交人</dt>
                    <dd className="font-medium text-slate-700">{item.contributor_name || '匿名'}</dd>
                  </div>
                  {item.region_tag && (
                    <div className="flex gap-1">
                      <dt>地区</dt>
                      <dd className="font-medium text-slate-700">{item.region_tag}</dd>
                    </div>
                  )}
                  {item.source_clue && (
                    <div className="flex min-w-0 gap-1">
                      <dt className="shrink-0">来源线索</dt>
                      <dd className="truncate font-medium text-slate-700">{item.source_clue}</dd>
                    </div>
                  )}
                </dl>

                {item.status === 'pending' ? (
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="min-w-0 flex-1">
                      <span className="mb-1 block text-xs font-semibold text-slate-500">
                        审核备注（可选，退回时建议填写依据）
                      </span>
                      <input
                        value={notes[item.id] ?? ''}
                        onChange={(event) =>
                          setNotes((current) => ({ ...current, [item.id]: event.target.value }))
                        }
                        maxLength={500}
                        placeholder="例如：来源为机构年报，已核对第 12 页"
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-[11.5px] text-[#0F172A] outline-none transition-colors focus:border-[#1E3A5F] focus:ring-2 focus:ring-[#1E3A5F]/15"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => void review(item, 'approve')}
                      disabled={busy || !canWrite}
                      aria-busy={busy}
                      title={canWrite ? undefined : '当前身份为只读访问，无法审核公众投稿'}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1E3A5F] px-4 text-[11.5px] font-semibold text-white transition-colors hover:bg-[#16293F] disabled:opacity-60"
                    >
                      <BadgeCheck className="size-3.5" aria-hidden="true" />
                      批准公开
                    </button>
                    <button
                      type="button"
                      onClick={() => void review(item, 'reject')}
                      disabled={busy || !canWrite}
                      title={canWrite ? undefined : '当前身份为只读访问，无法退回公众投稿'}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-[11.5px] font-semibold text-slate-700 transition-colors hover:border-rose-300 hover:text-rose-700 disabled:opacity-60"
                    >
                      <Undo2 className="size-3.5" aria-hidden="true" />
                      退回
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-dashed border-slate-200 pt-2.5 text-xs text-slate-500">
                    <span>
                      审核人：<strong className="font-semibold text-slate-700">{item.reviewer || '—'}</strong>
                    </span>
                    <span>审核时间：{formatMoment(item.reviewed_at)}</span>
                    {item.review_note && (
                      <span className="min-w-0">
                        备注：<strong className="font-semibold text-emerald-800">{item.review_note}</strong>
                      </span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <footer className="mt-4 flex items-center gap-1.5 border-t border-slate-100 pt-3 text-xs text-slate-400">
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        审核决定会随条目、投稿内容与审核备注一并留痕，可追溯。
      </footer>
    </section>
  );
}

export default PublicContributionReviewPanel;
