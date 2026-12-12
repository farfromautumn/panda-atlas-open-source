import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  ImagePlus,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { apiRequest } from '../services/httpWorkbenchRepository';
import { useSessionStore } from '../services/sessionStore';
import { getApiBaseUrl } from '../services/config';

export interface HomeBanner {
  id: string;
  title: string;
  subtitle: string;
  link_url: string;
  image_url: string;
  sort_order: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface EditDraft {
  title: string;
  subtitle: string;
  link_url: string;
}

const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp)$/i;

function mediaUrl(path: string | null | undefined): string {
  if (!path) return '';
  const normalized = path.trim().replace(/^(https?)\/\/+/i, (_, proto: string) => `${proto.toLowerCase()}://`);
  if (/^https?:\/\//i.test(normalized)) return normalized;
  return `${getApiBaseUrl()}${normalized.startsWith('/') ? '' : '/'}${normalized}`;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '操作失败，请稍后重试。';
}

const SectionNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="text-[12px] leading-relaxed text-[#475569]">{children}</p>
);

export const HomeBannerSettingsPanel: React.FC = () => {
  const session = useSessionStore();
  const isAdmin = session.auth.user?.role === 'admin';

  const [items, setItems] = useState<HomeBanner[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [title, setTitle] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [sortOrder, setSortOrder] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft>({ title: '', subtitle: '', link_url: '' });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const payload = await apiRequest<HomeBanner[]>('/api/v1/admin/home-banners');
      setItems(Array.isArray(payload) ? payload : []);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  useEffect(() => {
    if (!file) {
      setPreviewUrl('');
      return undefined;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const enabledCount = useMemo(() => items.filter((item) => item.enabled).length, [items]);

  const resetForm = () => {
    setTitle('');
    setSubtitle('');
    setLinkUrl('');
    setSortOrder('');
    setEnabled(true);
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0] ?? null;
    setError('');
    if (!selected) {
      setFile(null);
      return;
    }
    if (!ALLOWED_EXTENSIONS.test(selected.name) || (selected.type && !ALLOWED_TYPES.includes(selected.type))) {
      setError('仅支持 JPG / PNG / WebP 图片。');
      setFile(null);
      return;
    }
    if (selected.size > MAX_BYTES) {
      setError('图片需小于 8 MB。');
      setFile(null);
      return;
    }
    setFile(selected);
  };

  const handleUpload = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!title.trim()) {
      setError('请填写轮播标题。');
      return;
    }
    if (!file) {
      setError('请选择一张轮播图片。');
      return;
    }
    const body = new FormData();
    body.append('image', file);
    body.append('title', title.trim());
    body.append('subtitle', subtitle.trim());
    body.append('link_url', linkUrl.trim());
    body.append('enabled', enabled ? 'true' : 'false');
    if (sortOrder.trim()) body.append('sort_order', sortOrder.trim());
    setUploading(true);
    try {
      await apiRequest<HomeBanner>('/api/v1/admin/home-banners', { method: 'POST', body });
      setNotice('轮播图已上传，并已加入首页轮播。');
      resetForm();
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setUploading(false);
    }
  };

  const patchBanner = async (id: string, changes: Record<string, unknown>): Promise<HomeBanner> =>
    apiRequest<HomeBanner>(`/api/v1/admin/home-banners/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });

  const toggleEnabled = async (banner: HomeBanner) => {
    setPendingId(banner.id);
    setError('');
    setNotice('');
    try {
      const updated = await patchBanner(banner.id, { enabled: !banner.enabled });
      setItems((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setNotice(updated.enabled ? `已启用「${updated.title}」。` : `已停用「${updated.title}」。`);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPendingId(null);
    }
  };

  const moveBanner = async (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    const reordered = [...items];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    const previousOrder = new Map(items.map((item) => [item.id, item.sort_order]));
    setItems(reordered);
    setPendingId(moved.id);
    setError('');
    setNotice('');
    try {
      for (let position = 0; position < reordered.length; position += 1) {
        const item = reordered[position];
        const nextOrder = position * 10;
        if (previousOrder.get(item.id) !== nextOrder) {
          await patchBanner(item.id, { sort_order: nextOrder });
        }
      }
      setNotice('排序已更新。');
      await load();
    } catch (failure) {
      setError(errorText(failure));
      await load();
    } finally {
      setPendingId(null);
    }
  };

  const startEditing = (banner: HomeBanner) => {
    setEditingId(banner.id);
    setEditDraft({ title: banner.title, subtitle: banner.subtitle, link_url: banner.link_url });
  };

  const saveEditing = async (banner: HomeBanner) => {
    if (!editDraft.title.trim()) {
      setError('标题不能为空。');
      return;
    }
    setPendingId(banner.id);
    setError('');
    setNotice('');
    try {
      const updated = await patchBanner(banner.id, {
        title: editDraft.title.trim(),
        subtitle: editDraft.subtitle.trim(),
        link_url: editDraft.link_url.trim(),
      });
      setItems((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setEditingId(null);
      setNotice('轮播信息已保存。');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPendingId(null);
    }
  };

  const removeBanner = async (banner: HomeBanner) => {
    const confirmed = window.confirm(`确定删除轮播「${banner.title}」？删除后无法恢复。`);
    if (!confirmed) return;
    setPendingId(banner.id);
    setError('');
    setNotice('');
    try {
      await apiRequest<void>(`/api/v1/admin/home-banners/${banner.id}`, { method: 'DELETE' });
      setItems((current) => current.filter((item) => item.id !== banner.id));
      setNotice(`已删除「${banner.title}」。`);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPendingId(null);
    }
  };

  if (!isAdmin) {
    return (
      <section className="rounded-[6px] border border-slate-200 bg-white p-5">
        <h2 className="text-[14.5px] font-semibold text-[#0F172A]">百科首页轮播</h2>
        <SectionNote>
          首页轮播图仅支持管理员维护。当前账号没有管理权限，请联系管理员调整首页封面与推荐内容。
        </SectionNote>
      </section>
    );
  }

  return (
    <div className="space-y-4 text-[13px] text-[#0F172A]">
      <section className="rounded-[6px] border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-[14.5px] font-semibold text-[#0F172A]">百科首页轮播</h2>
            <SectionNote>
              首页顶部固定以「雪地招牌 · 默认封面」开篇，其后自动衔接在世熊猫生日祝福，再展示管理员上传的推荐轮播。
              默认封面不可删除、不可移出第一位。
            </SectionNote>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex h-9 items-center gap-1.5 rounded-[4px] border border-slate-200 bg-white px-3 text-[12.5px] text-[#475569] hover:text-[#0F172A] disabled:opacity-60"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            刷新列表
          </button>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-[4px] border border-slate-200 bg-[#F8FAFC] px-3 py-2.5">
            <p className="text-[11.5px] text-[#64748B]">固定第一屏</p>
            <p className="mt-1 text-[13px] font-medium text-[#0F172A]">雪地招牌 · 默认封面</p>
          </div>
          <div className="rounded-[4px] border border-slate-200 bg-[#F8FAFC] px-3 py-2.5">
            <p className="text-[11.5px] text-[#64748B]">自动生日祝福</p>
            <p className="mt-1 text-[13px] font-medium text-[#0F172A]">按北京时间取在世熊猫</p>
          </div>
          <div className="rounded-[4px] border border-slate-200 bg-[#F8FAFC] px-3 py-2.5">
            <p className="text-[11.5px] text-[#64748B]">自定义轮播</p>
            <p className="mt-1 text-[13px] font-medium text-[#0F172A]">
              共 {items.length} 张 · 启用 {enabledCount} 张
            </p>
          </div>
        </div>

        {error && (
          <p role="alert" className="mt-3 rounded-[4px] border border-[#F1C9C9] bg-[#FDF3F3] px-3 py-2 text-[12.5px] text-[#9B2C2C]">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="mt-3 rounded-[4px] border border-[#CDE3D2] bg-[#F2F8F3] px-3 py-2 text-[12.5px] text-[#2F6B45]">
            {notice}
          </p>
        )}
      </section>

      <section className="rounded-[6px] border border-slate-200 bg-white p-5" aria-label="上传轮播图">
        <h3 className="text-[13.5px] font-semibold text-[#0F172A]">新增轮播图</h3>
        <SectionNote>支持 JPG / PNG / WebP，单张不超过 8 MB；链接可用站内 #/ 路径或 https:// 地址。</SectionNote>

        <form className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px]" onSubmit={handleUpload}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="text-[12px] font-medium text-[#475569]">图片文件</span>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                onChange={handleFileChange}
                className="block w-full rounded-[4px] border border-slate-200 bg-white px-3 py-2 text-[12.5px] file:mr-3 file:rounded-[3px] file:border-0 file:bg-[#1E3A5F] file:px-3 file:py-1.5 file:text-[12px] file:text-white hover:border-slate-300"
              />
              <span className="text-[11.5px] text-[#64748B]">{file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : '尚未选择图片'}</span>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-[#475569]">标题</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={120}
                placeholder="例如：雪地里的冬日巡礼"
                className="h-9 rounded-[4px] border border-slate-200 px-3 text-[13px] text-[#0F172A] outline-none focus:border-[#1E3A5F]"
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-[#475569]">副标题（可选）</span>
              <input
                value={subtitle}
                onChange={(event) => setSubtitle(event.target.value)}
                maxLength={200}
                placeholder="一句简短说明"
                className="h-9 rounded-[4px] border border-slate-200 px-3 text-[13px] text-[#0F172A] outline-none focus:border-[#1E3A5F]"
              />
            </label>

            <label className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="text-[12px] font-medium text-[#475569]">跳转链接（可选）</span>
              <input
                value={linkUrl}
                onChange={(event) => setLinkUrl(event.target.value)}
                maxLength={500}
                placeholder="#/panda/1234 或 https://example.org/..."
                className="h-9 rounded-[4px] border border-slate-200 px-3 text-[13px] text-[#0F172A] outline-none focus:border-[#1E3A5F]"
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-[#475569]">排序值（越小越靠前）</span>
              <input
                value={sortOrder}
                onChange={(event) => setSortOrder(event.target.value.replace(/[^\d-]/g, ''))}
                inputMode="numeric"
                placeholder="留空则排在最后"
                className="h-9 rounded-[4px] border border-slate-200 px-3 text-[13px] text-[#0F172A] outline-none focus:border-[#1E3A5F]"
              />
            </label>

            <div className="flex flex-col justify-end gap-1.5">
              <span className="text-[12px] font-medium text-[#475569]">上传后状态</span>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                onClick={() => setEnabled((value) => !value)}
                className={`inline-flex h-9 w-fit items-center gap-2 rounded-[4px] border px-3 text-[12.5px] ${
                  enabled
                    ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white'
                    : 'border-slate-200 bg-white text-[#475569]'
                }`}
              >
                <span className={`h-2 w-2 rounded-full ${enabled ? 'bg-white' : 'bg-slate-300'}`} aria-hidden="true" />
                {enabled ? '立即启用' : '暂不启用'}
              </button>
            </div>

            <div className="sm:col-span-2 flex flex-wrap items-center gap-2 pt-1">
              <button
                type="submit"
                disabled={uploading}
                className="inline-flex h-9 items-center gap-1.5 rounded-[4px] bg-[#1E3A5F] px-4 text-[12.5px] font-medium text-white hover:bg-[#172F4D] disabled:opacity-60"
              >
                {uploading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <UploadCloud size={14} aria-hidden="true" />}
                {uploading ? '正在上传…' : '上传并加入轮播'}
              </button>
              <button
                type="button"
                onClick={resetForm}
                disabled={uploading}
                className="inline-flex h-9 items-center gap-1.5 rounded-[4px] border border-slate-200 bg-white px-3 text-[12.5px] text-[#475569] hover:text-[#0F172A] disabled:opacity-60"
              >
                <X size={14} aria-hidden="true" />
                清空
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-[12px] font-medium text-[#475569]">实时预览</p>
            <div className="relative aspect-[21/9] w-full overflow-hidden rounded-[6px] border border-slate-200 bg-[#F1F5F9]">
              {previewUrl ? (
                <img src={previewUrl} alt="待上传轮播预览" className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-[#94A3B8]">
                  <ImagePlus size={22} strokeWidth={1.5} aria-hidden="true" />
                  <span className="text-[11.5px]">选择图片后显示预览</span>
                </div>
              )}
              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#0F172A]/80 to-transparent p-2.5">
                <p className="truncate text-[12px] font-medium text-white">{title.trim() || '轮播标题'}</p>
                {subtitle.trim() && <p className="truncate text-[11px] text-white/75">{subtitle.trim()}</p>}
              </div>
              <span className="absolute left-2 top-2 rounded-full bg-[#0F172A]/55 px-2 py-0.5 text-[10.5px] text-white">
                精选推荐
              </span>
            </div>
            <SectionNote>预览仅展示图片与标题效果，实际首页会保持与雪地封面一致的圆角与遮罩。</SectionNote>
          </div>
        </form>
      </section>

      <section className="rounded-[6px] border border-slate-200 bg-white" aria-label="轮播列表">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h3 className="text-[13.5px] font-semibold text-[#0F172A]">自定义轮播列表</h3>
          <span className="text-[12px] text-[#64748B]">按排序值升序展示，可上下调整</span>
        </div>

        {loading && items.length === 0 && (
          <p className="px-5 py-8 text-center text-[12.5px] text-[#64748B]">正在加载轮播图…</p>
        )}
        {!loading && items.length === 0 && (
          <p className="px-5 py-8 text-center text-[12.5px] text-[#64748B]">
            暂无自定义轮播。上传一张图片后，它会排在生日祝福之后展示。
          </p>
        )}

        <ul className="divide-y divide-slate-200">
          {items.map((banner, index) => {
            const editing = editingId === banner.id;
            const busy = pendingId === banner.id;
            return (
              <li key={banner.id} className="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <img
                    src={mediaUrl(banner.image_url)}
                    alt={`${banner.title} 缩略图`}
                    className="h-14 w-24 shrink-0 rounded-[4px] border border-slate-200 object-cover"
                    loading="lazy"
                  />
                  <div className="min-w-0 flex-1">
                    {editing ? (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <input
                          value={editDraft.title}
                          onChange={(event) => setEditDraft((draft) => ({ ...draft, title: event.target.value }))}
                          maxLength={120}
                          aria-label="轮播标题"
                          className="h-8 rounded-[4px] border border-slate-200 px-2.5 text-[12.5px] outline-none focus:border-[#1E3A5F]"
                        />
                        <input
                          value={editDraft.subtitle}
                          onChange={(event) => setEditDraft((draft) => ({ ...draft, subtitle: event.target.value }))}
                          maxLength={200}
                          aria-label="轮播副标题"
                          placeholder="副标题（可选）"
                          className="h-8 rounded-[4px] border border-slate-200 px-2.5 text-[12.5px] outline-none focus:border-[#1E3A5F]"
                        />
                        <input
                          value={editDraft.link_url}
                          onChange={(event) => setEditDraft((draft) => ({ ...draft, link_url: event.target.value }))}
                          maxLength={500}
                          aria-label="跳转链接"
                          placeholder="跳转链接（可选）"
                          className="h-8 rounded-[4px] border border-slate-200 px-2.5 text-[12.5px] outline-none focus:border-[#1E3A5F] sm:col-span-2"
                        />
                      </div>
                    ) : (
                      <>
                        <p className="truncate text-[13px] font-medium text-[#0F172A]">{banner.title}</p>
                        {banner.subtitle && (
                          <p className="truncate text-[12px] text-[#475569]">{banner.subtitle}</p>
                        )}
                        <p className="truncate text-[11.5px] text-[#94A3B8]">
                          排序 {banner.sort_order}
                          {banner.link_url ? ` · ${banner.link_url}` : ' · 无跳转链接'}
                        </p>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 lg:shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={banner.enabled}
                    aria-label={banner.enabled ? `停用 ${banner.title}` : `启用 ${banner.title}`}
                    onClick={() => void toggleEnabled(banner)}
                    disabled={busy}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] border px-2.5 text-[12px] disabled:opacity-60 ${
                      banner.enabled
                        ? 'border-[#CDE3D2] bg-[#F2F8F3] text-[#2F6B45]'
                        : 'border-slate-200 bg-white text-[#64748B]'
                    }`}
                  >
                    <Eye size={13} aria-hidden="true" />
                    {banner.enabled ? '已启用' : '已停用'}
                  </button>
                  <button
                    type="button"
                    aria-label={`上移 ${banner.title}`}
                    onClick={() => void moveBanner(index, -1)}
                    disabled={busy || index === 0}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] border border-slate-200 bg-white text-[#475569] hover:text-[#0F172A] disabled:opacity-40"
                  >
                    <ArrowUp size={14} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`下移 ${banner.title}`}
                    onClick={() => void moveBanner(index, 1)}
                    disabled={busy || index === items.length - 1}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] border border-slate-200 bg-white text-[#475569] hover:text-[#0F172A] disabled:opacity-40"
                  >
                    <ArrowDown size={14} aria-hidden="true" />
                  </button>
                  {editing ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void saveEditing(banner)}
                        disabled={busy}
                        className="inline-flex h-8 items-center rounded-[4px] bg-[#1E3A5F] px-3 text-[12px] text-white hover:bg-[#172F4D] disabled:opacity-60"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        disabled={busy}
                        className="inline-flex h-8 items-center rounded-[4px] border border-slate-200 bg-white px-3 text-[12px] text-[#475569] hover:text-[#0F172A] disabled:opacity-60"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`编辑 ${banner.title}`}
                      onClick={() => startEditing(banner)}
                      className="inline-flex h-8 items-center gap-1 rounded-[4px] border border-slate-200 bg-white px-2.5 text-[12px] text-[#475569] hover:text-[#0F172A]"
                    >
                      <Pencil size={13} aria-hidden="true" />
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`删除 ${banner.title}`}
                    onClick={() => void removeBanner(banner)}
                    disabled={busy}
                    className="inline-flex h-8 items-center gap-1 rounded-[4px] border border-[#F1C9C9] bg-white px-2.5 text-[12px] text-[#9B2C2C] hover:bg-[#FDF3F3] disabled:opacity-60"
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    删除
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
};
