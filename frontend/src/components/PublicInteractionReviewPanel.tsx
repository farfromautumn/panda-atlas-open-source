import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BadgeCheck,
  CircleAlert,
  Film,
  Image as ImageIcon,
  MessageSquare,
  Pin,
  RefreshCw,
  ShieldCheck,
  Undo2,
  EyeOff,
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
import {
  fetchAdminInteractions,
  moderateAdminInteractionComment,
  reviewAdminInteractionMedia,
  type AdminInteractionQueue,
  type PublicInteractionComment,
  type PublicInteractionMedia,
} from '@/public-wiki/publicApi';

/**
 * 详情页互动审核面板（独立组件，Scheme A 纯白高对比风格）。
 *
 * 覆盖两条队列：
 *  1. 影像投稿：``GET /api/v1/admin/interactions`` 读取，批准后对
 *     所有访客公开，退回则保留审核备注供上传者查看；
 *  2. 社区留言：审核员可置顶 / 取消置顶 / 隐藏 / 恢复。
 *
 * 由工作台管理员或审核员挂载即可使用，不依赖任何页面级布局。
 */

type MediaFilter = 'pending' | 'approved' | 'rejected' | 'all';
type CommentFilter = 'all' | 'published' | 'hidden';

const API_BASE = getApiBaseUrl();

const MEDIA_FILTERS: Array<{ value: MediaFilter; label: string }> = [
  { value: 'pending', label: '待审核影像' },
  { value: 'approved', label: '已公开影像' },
  { value: 'rejected', label: '已退回影像' },
  { value: 'all', label: '全部影像' },
];

const MEDIA_STATUS_STYLES: Record<string, string> = {
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  approved: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  rejected: 'bg-rose-50 text-rose-700 border-rose-200',
};

const MEDIA_STATUS_LABELS: Record<string, string> = {
  pending: '待机构审核',
  approved: '游客共创已审核',
  rejected: '已退回',
};

function formatMoment(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString('zh-CN', { hour12: false });
}

async function demoAdminRequest<T>(
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<T> {
  // 云端全量体验没有 accessToken：不发送 Authorization 头，由后端演示管理员会话判定身份。
  const headers = new Headers(init.headers ?? {});
  headers.set('Accept', 'application/json');
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, headers, signal });
  } catch {
    throw new Error('无法连接后台服务，请稍后重试。');
  }
  if (!response.ok) {
    let detail = `请求失败（${response.status}）`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === 'string') detail = payload.detail;
    } catch {
      /* 忽略非 JSON 错误体 */
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

function loadInteractions(
  token: string | null,
  status: MediaFilter,
  signal?: AbortSignal,
): Promise<AdminInteractionQueue> {
  if (token) return fetchAdminInteractions(token, status, signal);
  return demoAdminRequest<AdminInteractionQueue>(
    `/api/v1/admin/interactions?status=${status}`,
    {},
    signal,
  );
}

function reviewInteractionMedia(
  token: string | null,
  mediaId: string,
  decision: 'approve' | 'reject',
  reviewNote: string,
): Promise<PublicInteractionMedia> {
  if (token) return reviewAdminInteractionMedia(token, mediaId, decision, reviewNote);
  return demoAdminRequest<PublicInteractionMedia>(
    `/api/v1/admin/interactions/media/${encodeURIComponent(mediaId)}/review`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, review_note: reviewNote }),
    },
  );
}

function moderateInteractionComment(
  token: string | null,
  commentId: string,
  decision: 'approve' | 'hide' | 'pin' | 'unpin',
): Promise<PublicInteractionComment> {
  if (token) return moderateAdminInteractionComment(token, commentId, decision);
  return demoAdminRequest<PublicInteractionComment>(
    `/api/v1/admin/interactions/comments/${encodeURIComponent(commentId)}/moderate`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    },
  );
}

export interface PublicInteractionReviewPanelProps {
  /** 额外容器类名，方便嵌入不同页面宽度。 */
  className?: string;
  /** 初始影像筛选状态，默认聚焦待审核。 */
  defaultMediaStatus?: MediaFilter;
}

export function PublicInteractionReviewPanel({
  className,
  defaultMediaStatus = 'pending',
}: PublicInteractionReviewPanelProps) {
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>(defaultMediaStatus);
  const [commentFilter, setCommentFilter] = useState<CommentFilter>('all');
  const [data, setData] = useState<AdminInteractionQueue | null>(null);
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

  const load = useCallback(async (nextFilter: MediaFilter, signal?: AbortSignal) => {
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
      const response = await loadInteractions(accessToken, nextFilter, signal);
      if (signal?.aborted) return;
      setData(response);
    } catch (failure) {
      if (signal?.aborted) return;
      setError(failure instanceof Error ? failure.message : '无法加载互动审核队列。');
      setData(null);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    const controller = new AbortController();
    void load(mediaFilter, controller.signal);
    return () => controller.abort();
  }, [mediaFilter, load, token, canRead, refresh]);

  const stats = data?.stats;
  const media = useMemo(() => data?.media ?? [], [data]);
  const comments = useMemo(() => {
    const items = data?.comments ?? [];
    return commentFilter === 'all'
      ? items
      : items.filter((comment) => comment.status === commentFilter);
  }, [data, commentFilter]);

  const reviewMedia = async (item: PublicInteractionMedia, decision: 'approve' | 'reject') => {
    if (!canWrite) {
      setError('当前身份为只读访问，无法审核影像投稿。');
      return;
    }
    const accessToken = sessionStore.getSnapshot().auth.accessToken;
    setActionId(item.id);
    setToast('');
    setError('');
    try {
      const updated = await reviewInteractionMedia(
        accessToken, item.id, decision, (notes[item.id] ?? '').trim(),
      );
      setToast(
        decision === 'approve'
          ? `已批准《${updated.title}》，现在所有访客都能看到这条共创影像。`
          : `已退回《${updated.title}》，仅上传者可见退回备注。`,
      );
      setNotes((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      setRefresh((previous) => previous + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '影像审核失败，请稍后重试。');
    } finally {
      setActionId(null);
    }
  };

  const moderateComment = async (
    comment: PublicInteractionComment,
    decision: 'approve' | 'hide' | 'pin' | 'unpin',
  ) => {
    if (!canWrite) {
      setError('当前身份为只读访问，无法管理社区留言。');
      return;
    }
    const accessToken = sessionStore.getSnapshot().auth.accessToken;
    setActionId(comment.id);
    setToast('');
    setError('');
    try {
      const updated = await moderateInteractionComment(accessToken, comment.id, decision);
      const text: Record<'approve' | 'hide' | 'pin' | 'unpin', string> = {
        approve: `已恢复公开 ${updated.author} 的留言。`,
        hide: `已隐藏 ${updated.author} 的留言，访客不再可见。`,
        pin: `已置顶 ${updated.author} 的留言。`,
        unpin: `已取消 ${updated.author} 的留言置顶。`,
      };
      setToast(text[decision]);
      setRefresh((previous) => previous + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '留言管理失败，请稍后重试。');
    } finally {
      setActionId(null);
    }
  };

  return (
    <section
      className={
        'w-full min-w-0 max-w-full rounded-2xl border border-slate-200 bg-white p-4 text-[#0F172A] shadow-[0_18px_40px_-34px_rgba(15,23,42,0.35)] sm:p-5 '
        + (className ?? '')
      }
      aria-labelledby="public-interaction-review-title"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#1E3A5F]">
            详情页互动 · 机构审核
          </p>
          <h2
            id="public-interaction-review-title"
            className="mt-1 flex items-center gap-2 text-[15px] font-bold text-[#0F172A]"
          >
            <ShieldCheck className="size-4 text-[#1E3A5F]" aria-hidden="true" />
            游客共创影像与社区留言
          </h2>
          <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
            影像投稿审核通过后才对全站访客公开；社区留言即时公开，可置顶或隐藏不友善内容。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {stats && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-800">
                待审影像 {stats.pending_media}
              </span>
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-emerald-800">
                已公开 {stats.approved_media}
              </span>
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-slate-600">
                已退回 {stats.rejected_media}
              </span>
              <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-sky-800">
                留言 {stats.comments}
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => void load(mediaFilter)}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-[#1E3A5F] transition-colors hover:border-[#1E3A5F] hover:bg-slate-50 disabled:opacity-60"
            disabled={loading}
          >
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
            刷新
          </button>
        </div>
      </header>

      <div className="mt-4 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="按影像审核状态筛选">
        {MEDIA_FILTERS.map((option) => {
          const active = option.value === mediaFilter;
          return (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMediaFilter(option.value)}
              className={
                'rounded-full border px-3 py-1.5 text-[11.5px] font-semibold transition-colors '
                + (active
                  ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white'
                  : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-[#0F172A]')
              }
            >
              {option.label}
              {stats && option.value !== 'all' && (
                <span className="ml-1.5 opacity-70">
                  {option.value === 'pending'
                    ? stats.pending_media
                    : option.value === 'approved'
                      ? stats.approved_media
                      : stats.rejected_media}
                </span>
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
            请使用管理员或审核员账号登录工作台后再查看游客投稿与社区留言。
          </p>
        </div>
      )}

      {canRead && loading && media.length === 0 && (
        <div className="mt-4 grid gap-2.5 sm:grid-cols-2" aria-hidden="true">
          {[0, 1].map((index) => (
            <div key={index} className="animate-pulse rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="h-24 w-full rounded-lg bg-slate-200" />
              <div className="mt-2 h-3 w-1/2 rounded bg-slate-200" />
              <div className="mt-2 h-3 w-3/4 rounded bg-slate-200" />
            </div>
          ))}
        </div>
      )}

      {canRead && !loading && media.length === 0 && !error && (
        <div className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-9 text-center">
          <Film className="mx-auto size-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-[12.5px] font-semibold text-[#0F172A]">
            {mediaFilter === 'pending' ? '当前没有待审核的影像投稿' : '该状态下暂无影像'}
          </p>
          <p className="mt-1 text-[11.5px] text-slate-500">
            访客从详情页上传的照片与视频会先进入待审核队列。
          </p>
        </div>
      )}

      {media.length > 0 && (
        <ul className="mt-4 grid gap-2.5 lg:grid-cols-2">
          {media.map((item) => {
            const busy = actionId === item.id;
            const absoluteUrl = `${API_BASE}${item.url}`;
            return (
              <li key={item.id} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="flex gap-3">
                  <div className="h-24 w-32 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
                    {item.kind === 'photo' ? (
                      <a href={absoluteUrl} target="_blank" rel="noopener noreferrer">
                        <img
                          src={absoluteUrl}
                          alt={item.title}
                          className="h-full w-full object-cover"
                          loading="lazy"
                        />
                      </a>
                    ) : (
                      <video
                        src={absoluteUrl}
                        controls
                        preload="metadata"
                        playsInline
                        className="h-full w-full object-cover"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-600">
                        {item.kind === 'photo' ? <ImageIcon className="size-3" /> : <Film className="size-3" />}
                        {item.kind === 'photo' ? '照片' : '视频'}
                      </span>
                      <span
                        className={
                          'rounded-full border px-2 py-0.5 text-xs font-semibold '
                          + (MEDIA_STATUS_STYLES[item.status] ?? 'border-slate-200 bg-slate-50 text-slate-600')
                        }
                      >
                        {MEDIA_STATUS_LABELS[item.status] ?? item.status}
                      </span>
                      <span className="ml-auto font-mono text-xs text-slate-400">
                        {formatMoment(item.created_at)}
                      </span>
                    </div>
                    <h3 className="mt-1.5 truncate text-[13px] font-bold leading-snug text-[#0F172A]">
                      {item.title}
                    </h3>
                    {item.caption && (
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-5 text-slate-600">
                        {item.caption}
                      </p>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                      <span>投稿人：<strong className="font-semibold text-slate-700">{item.author}</strong></span>
                      {item.shot_date && <span>拍摄：{item.shot_date}</span>}
                      <a
                        href={`#/panda/${encodeURIComponent(item.panda_id)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold text-[#1E3A5F] underline-offset-2 hover:underline"
                      >
                        查看个体档案
                      </a>
                    </div>
                  </div>
                </div>

                {item.status === 'pending' ? (
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="min-w-0 flex-1">
                      <span className="mb-1 block text-xs font-semibold text-slate-500">
                        审核备注（可选，退回时建议写明依据）
                      </span>
                      <input
                        value={notes[item.id] ?? ''}
                        onChange={(event) =>
                          setNotes((current) => ({ ...current, [item.id]: event.target.value }))
                        }
                        maxLength={300}
                        placeholder="例如：与个体档案一致，允许公开"
                        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-[11.5px] text-[#0F172A] outline-none transition-colors focus:border-[#1E3A5F] focus:ring-2 focus:ring-[#1E3A5F]/15"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => void reviewMedia(item, 'approve')}
                      disabled={busy || !canWrite}
                      aria-busy={busy}
                      title={canWrite ? undefined : '当前身份为只读访问，无法审核影像投稿'}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1E3A5F] px-4 text-[11.5px] font-semibold text-white transition-colors hover:bg-[#16293F] disabled:opacity-60"
                    >
                      <BadgeCheck className="size-3.5" aria-hidden="true" />
                      批准公开
                    </button>
                    <button
                      type="button"
                      onClick={() => void reviewMedia(item, 'reject')}
                      disabled={busy || !canWrite}
                      title={canWrite ? undefined : '当前身份为只读访问，无法审核影像投稿'}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-[11.5px] font-semibold text-slate-700 transition-colors hover:border-rose-300 hover:text-rose-700 disabled:opacity-60"
                    >
                      <Undo2 className="size-3.5" aria-hidden="true" />
                      退回
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-dashed border-slate-200 pt-2.5 text-xs text-slate-500">
                    <span>审核人：<strong className="font-semibold text-slate-700">{item.reviewer || '—'}</strong></span>
                    <span>审核时间：{formatMoment(item.reviewed_at)}</span>
                    {item.review_note && (
                      <span className="min-w-0">
                        备注：<strong className="font-semibold text-slate-700">{item.review_note}</strong>
                      </span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-6 border-t border-slate-100 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-[13px] font-bold text-[#0F172A]">
            <MessageSquare className="size-4 text-[#1E3A5F]" aria-hidden="true" />
            社区留言管理
            <span className="text-[11px] font-medium text-slate-400">
              {comments.length} 条
            </span>
          </h3>
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="按留言状态筛选">
            {([
              { value: 'all', label: '全部' },
              { value: 'published', label: '公开中' },
              { value: 'hidden', label: '已隐藏' },
            ] as Array<{ value: CommentFilter; label: string }>).map((option) => {
              const active = option.value === commentFilter;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCommentFilter(option.value)}
                  className={
                    'rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors '
                    + (active
                      ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300')
                  }
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        {comments.length === 0 ? (
          <p className="mt-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center text-[11.5px] text-slate-500">
            暂无社区留言。
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {comments.map((comment) => {
              const busy = actionId === comment.id;
              return (
                <li key={comment.id} className="rounded-xl border border-slate-200 bg-white px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-[12px] font-bold text-[#0F172A]">{comment.author}</strong>
                    {comment.pinned && (
                      <span className="inline-flex items-center gap-0.5 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-xs font-semibold text-sky-800">
                        <Pin className="size-2.5" aria-hidden="true" /> 已置顶
                      </span>
                    )}
                    {comment.tag && (
                      <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                        {comment.tag}
                      </span>
                    )}
                    <span
                      className={
                        'rounded-full border px-1.5 py-0.5 text-xs font-semibold '
                        + (comment.status === 'hidden'
                          ? 'border-rose-200 bg-rose-50 text-rose-700'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800')
                      }
                    >
                      {comment.status === 'hidden' ? '已隐藏' : '公开中'}
                    </span>
                    <span className="ml-auto font-mono text-xs text-slate-400">
                      {formatMoment(comment.created_at)}
                    </span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-[11.5px] leading-6 text-slate-600">
                    {comment.body}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {comment.status === 'published' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void moderateComment(comment, comment.pinned ? 'unpin' : 'pin')}
                          disabled={busy || !canWrite}
                          title={canWrite ? undefined : '当前身份为只读访问，无法管理社区留言'}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 transition-colors hover:border-[#1E3A5F] hover:text-[#1E3A5F] disabled:opacity-60"
                        >
                          <Pin className="size-3" aria-hidden="true" />
                          {comment.pinned ? '取消置顶' : '置顶'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void moderateComment(comment, 'hide')}
                          disabled={busy || !canWrite}
                          title={canWrite ? undefined : '当前身份为只读访问，无法管理社区留言'}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 transition-colors hover:border-rose-300 hover:text-rose-700 disabled:opacity-60"
                        >
                          <EyeOff className="size-3" aria-hidden="true" />
                          隐藏
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void moderateComment(comment, 'approve')}
                        disabled={busy || !canWrite}
                        title={canWrite ? undefined : '当前身份为只读访问，无法管理社区留言'}
                        className="inline-flex items-center gap-1 rounded-md bg-[#1E3A5F] px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-[#16293F] disabled:opacity-60"
                      >
                        <BadgeCheck className="size-3" aria-hidden="true" />
                        恢复公开
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <footer className="mt-4 flex items-center gap-1.5 border-t border-slate-100 pt-3 text-xs text-slate-400">
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        审核与置顶决定会随条目、审核人、备注与时间一并留痕，可追溯。
      </footer>
    </section>
  );
}

export default PublicInteractionReviewPanel;
