import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  History,
  Search,
  Undo2,
  X,
} from 'lucide-react';

import { SemanticTimeBadges, StructuredFieldsTags, getResearchFieldLabel } from './ResearchMetadataBadges';
import { researchApi } from '../services/researchApi';
import {
  canWriteReviewActions,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  NavigateOptions,
  PublishQueueItem,
  PublishQueueStatus,
  WorkbenchRoute,
} from '../types/verification';

interface PublishQueueSectionProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
  onDecisionCompleted?: () => void;
}

const CATEGORY_LABELS: Record<string, string> = {
  location: '现居场馆/地点',
  gender: '性别',
  birth: '出生信息',
  identity: '身份/谱系',
  kinship: '亲缘关系',
  event: '动态事件',
  other: '其他属性',
};

const ORIGIN_LABELS: Record<string, string> = {
  auto_no_conflict: 'AI 核验补全',
  conflict_resolved: '人工裁决通过',
};

const STATUS_TABS: Array<{ key: 'all' | PublishQueueStatus; label: string }> = [
  { key: 'pending', label: '待审批发布' },
  { key: 'approved', label: '已批准' },
  { key: 'rejected', label: '已退回' },
  { key: 'all', label: '全部' },
];

type StageTone = 'ok' | 'pending' | 'danger' | 'muted' | 'amber';

const STAGE_TONE_CLASS: Record<StageTone, string> = {
  ok: 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]',
  pending: 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]',
  danger: 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]',
  muted: 'border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)]',
  amber: 'border-[#FCD34D] bg-[#FFFBEB] text-[#92400E]',
};

function StagePill({ label, tone }: { label: string; tone: StageTone }) {
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-[4px] border px-1.5 py-0.5 text-[12px] leading-none ${STAGE_TONE_CLASS[tone]}`}
    >
      {label}
    </span>
  );
}

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category;
}

function fieldLabelFor(item: PublishQueueItem): string {
  const fields = item.structured_fields ?? {};
  if (item.category === 'birth') {
    if (fields.die_time || fields.death_date) return '去世日期';
    if (fields.birth_place && !fields.birth_date) return '出生地';
    if (fields.birth_date) return '出生日期';
  }
  if (item.category === 'identity') {
    if (fields.aliases && !fields.studbook_id && !fields.name) return '别名';
    if (fields.name && !fields.studbook_id) return '熊猫名称';
    if (fields.studbook_id) return '谱系号';
  }
  return categoryLabel(item.category);
}

const BARE_DATE_RE = /^\d{4}(?:[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?)?$/;

function containsDateValue(text: string, rawDate: string): boolean {
  if (!text || !rawDate) return false;
  if (text.includes(rawDate)) return true;
  const match = rawDate.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?/);
  if (!match) return false;
  const [, year, month, day] = match;
  const m = String(Number(month));
  const d = day ? String(Number(day)) : '';
  return d ? text.includes(`${year}年${m}月${d}日`) || text.includes(`${year}年${month}月${day}日`) : text.includes(`${year}年${m}月`);
}

function businessStage(item: PublishQueueItem): { label: string; tone: StageTone } {
  if (item.business_applied) {
    return {
      label: `已更新本地库${item.business_version != null ? ` v${item.business_version}` : ''}`,
      tone: 'ok',
    };
  }
  return { label: '待批准后应用', tone: 'pending' };
}

function approvalStage(item: PublishQueueItem): { label: string; tone: StageTone } {
  if (item.status === 'approved') return { label: '已批准', tone: 'ok' };
  if (item.status === 'rejected') return { label: '已退回', tone: 'danger' };
  return { label: '待人工批准', tone: 'pending' };
}

function miniprogramStage(item: PublishQueueItem): { label: string; tone: StageTone } {
  if (item.status === 'approved') return { label: '已进同步清单', tone: 'ok' };
  if (item.status === 'rejected') return { label: '未同步', tone: 'muted' };
  return { label: '待批准后同步', tone: 'pending' };
}

const CATEGORY_FIELD_KEYS: Record<string, string[]> = {
  location: ['location', 'current_location', 'location_zh'],
  gender: ['gender', 'gender_zh'],
  birth: ['birth_date', 'birth_place', 'die_time', 'death_date'],
  identity: ['studbook_id', 'name', 'aliases'],
  kinship: ['kinship', 'offspring_birth_year', 'offspring_gender'],
  event: ['event_name', 'event', 'events', 'title', 'summary', 'description'],
  other: ['summary'],
};

const BASELINE_LABELS: Record<string, string[]> = {
  location: ['现居地', '现居场馆', '所在地', '居住地'],
  gender: ['性别'],
  birth: ['出生日期', '出生', '出生地', '去世日期'],
  identity: ['谱系号', '姓名', '别名'],
  kinship: ['亲缘关系'],
  event: ['发生时间', '事件时间', '出发时间', '到达时间'],
  other: ['摘要'],
};

function structuredValue(
  fields: PublishQueueItem['structured_fields'],
  keys: string[],
): string {
  for (const key of keys) {
    const value = fields?.[key];
    if (value != null && String(value).trim()) return String(value);
  }
  return '';
}

function extractLabeled(text: string | null | undefined, labels: string[]): string {
  if (!text) return '';
  for (const label of labels) {
    const match = text.match(new RegExp(`${label}[:：]\\s*([^；;。\\n]+)`));
    if (match) return match[1].trim();
  }
  return '';
}

function baselineFor(item: PublishQueueItem): string {
  const projected = item.baseline_field_value?.trim();
  if (projected && projected !== '暂无记录' && projected !== '未记载') return projected;
  if (item.category === 'event') return '';
  const summary = item.before_summary?.trim();
  if (!summary || summary === '暂无记录') return '';
  const labeled = extractLabeled(summary, BASELINE_LABELS[item.category] ?? []);
  if (labeled && labeled !== '暂无记录') return labeled;
  if (item.category === 'kinship') {
    const narrative = summary.match(/(?:父亲|母亲)[^；。]{0,40}/);
    if (narrative) return narrative[0].trim();
  }
  return '';
}

function proposedFor(item: PublishQueueItem): string {
  if (item.category === 'event') {
    const fields = item.structured_fields ?? {};
    const eventTextRaw = structuredValue(fields, CATEGORY_FIELD_KEYS.event);
    const statement = (item.after_summary?.split(/[。\n]/)[0] ?? '').trim();
    const eventDate =
      structuredValue(fields, ['event_date', 'transfer_date', 'arrival_date', 'departure_date', 'event_time', 'valid_from']) ||
      item.event_time?.trim() ||
      item.valid_from?.trim() ||
      '';
    let eventName = eventTextRaw && !BARE_DATE_RE.test(eventTextRaw.trim()) ? eventTextRaw.trim() : statement;
    if (!eventName || BARE_DATE_RE.test(eventName)) {
      eventName = item.verbatim_quote?.trim() || statement || eventTextRaw.trim();
    }
    if (eventName && eventDate && !containsDateValue(eventName, eventDate)) {
      return `${eventName}（${eventDate}）`;
    }
    return eventName || eventDate;
  }
  const structured = structuredValue(item.structured_fields, CATEGORY_FIELD_KEYS[item.category] ?? []);
  if (structured) return structured;
  const labeled = extractLabeled(item.after_summary, BASELINE_LABELS[item.category] ?? []);
  if (labeled) return labeled;
  return (item.after_summary?.split(/[。\n]/)[0] ?? '').trim();
}

function changeReasonFor(item: PublishQueueItem): string {
  const explicit = item.change_reason?.trim();
  if (explicit) return explicit;
  if (item.category === 'event') return '动态更新';
  const before = baselineFor(item);
  if (!before) return item.category === 'kinship' ? '谱系补全' : '缺失补全';
  if (item.category === 'location') return '迁移更新';
  return '信息纠错';
}

function csvCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_HEADERS = [
  '熊猫',
  '谱系号',
  '变更字段',
  '原有信息',
  '拟更新信息',
  '变更原因',
  '业务库状态',
  '发布审批',
  '小程序同步',
  '来源',
  '原文',
  '入队时间',
];

function buildCsv(items: PublishQueueItem[]): string {
  const lines = [CSV_HEADERS.map(csvCell).join(',')];
  for (const item of items) {
    lines.push(
      [
        item.panda_name,
        item.studbook_id ?? '',
        fieldLabelFor(item),
        baselineFor(item) || '暂无记录',
        proposedFor(item) || item.after_summary || '',
        changeReasonFor(item),
        businessStage(item).label,
        approvalStage(item).label,
        miniprogramStage(item).label,
        item.source_name,
        item.verbatim_quote,
        item.created_at,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}

function todayStamp(): string {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
}

function triggerDownload(content: string, fileName: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export const PublishQueueSection: React.FC<PublishQueueSectionProps> = ({
  onNavigate,
  onDecisionCompleted,
}) => {
  const session = useSessionStore();
  const viewerOnly = session.health?.mirrorReadOnly || isViewerRole(session.auth.user);
  const canWrite = !viewerOnly && canWriteReviewActions(session.auth.user);

  const [statusFilter, setStatusFilter] = useState<'all' | PublishQueueStatus>('pending');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [originFilter, setOriginFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<PublishQueueItem[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [downloadingFormat, setDownloadingFormat] = useState<'json' | 'xlsx' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchNote, setBatchNote] = useState('');
  const [batchBusy, setBatchBusy] = useState<'approve' | 'reject' | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [drawerId, setDrawerId] = useState<string | null>(null);

  const decisionBusy = loading || Boolean(busyId || batchBusy);

  useEffect(() => {
    if (!session.auth.user) {
      setItems([]);
      return;
    }
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    researchApi
      .listPublishQueue()
      .then((list) => {
        if (active) setItems(list);
      })
      .catch((err: unknown) => {
        if (active) setErrorMsg(err instanceof Error ? err.message : '加载小程序待发布队列失败。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [session.auth.user, refresh]);

  useEffect(() => {
    setSelectedIds([]);
  }, [statusFilter]);

  useEffect(() => {
    if (!drawerId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerId]);

  const counts = useMemo(
    () => ({
      pending: items.filter((item) => item.status === 'pending').length,
      approved: items.filter((item) => item.status === 'approved').length,
      rejected: items.filter((item) => item.status === 'rejected').length,
      all: items.length,
    }),
    [items],
  );

  const filteredItems = useMemo(() => {
    const query = search.trim().toLowerCase();
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (originFilter !== 'all' && item.origin !== originFilter) return false;
      if (query) {
        const haystack = [
          item.panda_name,
          item.studbook_id,
          categoryLabel(item.category),
          item.before_summary,
          item.after_summary,
          item.source_name,
          item.verbatim_quote,
          ...Object.values(item.structured_fields ?? {}),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [items, statusFilter, categoryFilter, originFilter, search]);

  const selectablePending = filteredItems.filter((item) => item.status === 'pending');
  const selectedRows = useMemo(
    () => items.filter((item) => selectedIds.includes(item.id)),
    [items, selectedIds],
  );
  const selectedPending = selectedRows.filter((item) => item.status === 'pending');
  const allVisibleSelected =
    selectablePending.length > 0 && selectablePending.every((item) => selectedIds.includes(item.id));
  const drawerItem = drawerId ? items.find((item) => item.id === drawerId) ?? null : null;

  const toggleSelection = (itemId: string) => {
    setSelectedIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
    );
  };

  const toggleSelectAll = () => {
    const visibleIds = selectablePending.map((item) => item.id);
    if (allVisibleSelected) {
      setSelectedIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const handleBatchDecision = async (action: 'approve' | 'reject') => {
    if (!canWrite || batchBusy || busyId || loading || selectedPending.length === 0) return;
    setBatchBusy(action);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await researchApi.batchDecidePublishQueueItems({
        item_ids: selectedPending.map((item) => item.id),
        action,
        note: batchNote.trim() || undefined,
      });
      const skippedHint = result.skipped > 0 ? `，跳过 ${result.skipped} 项（非待审批或状态已变化）` : '';
      setNoticeMsg(
        action === 'approve'
          ? `已批量批准发布 ${result.succeeded} 项${skippedHint}，小程序下次读取时将展示已批准内容。`
          : `已批量退回 ${result.succeeded} 项${skippedHint}。`,
      );
      setSelectedIds([]);
      setBatchNote('');
      onDecisionCompleted?.();
      setLoading(true);
      setRefresh((value) => value + 1);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '批量更新待发布队列状态失败。');
    } finally {
      setBatchBusy(null);
    }
  };

  const handleDecision = async (itemId: string, action: 'approve' | 'reject') => {
    if (!canWrite || busyId || batchBusy || loading) return;
    setBusyId(itemId);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const updated = await researchApi.decidePublishQueueItem(itemId, {
        action,
        note: notes[itemId]?.trim() || undefined,
      });
      setNoticeMsg(
        action === 'approve'
          ? `已批准「${updated.panda_name}」的发布申请${updated.business_applied ? `，业务库已于此前更新至 v${updated.business_version ?? '?'}，本次未重复修改版本号` : ''}，可继续导出同步小程序审校清单。`
          : `已退回「${updated.panda_name}」的待发布条目。`,
      );
      onDecisionCompleted?.();
      setLoading(true);
      setRefresh((value) => value + 1);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新待发布队列状态失败。');
    } finally {
      setBusyId(null);
    }
  };

  const handleExport = async (format: 'json' | 'xlsx') => {
    if (downloadingFormat) return;
    setDownloadingFormat(format);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const { fileName } = await researchApi.downloadPublishQueueExport(format);
      setNoticeMsg(`已导出并下载「${fileName}」（仅供机构离线复核，不向小程序生产库自动回写）。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '导出待发布文件失败。');
    } finally {
      setDownloadingFormat(null);
    }
  };

  const handleExportSelectedCsv = () => {
    if (selectedRows.length === 0) return;
    triggerDownload(
      buildCsv(selectedRows),
      `panda-publish-selected-${todayStamp()}.csv`,
      'text/csv;charset=utf-8',
    );
    setNoticeMsg(`已导出选中记录 ${selectedRows.length} 条（CSV，仅含勾选行）。`);
  };

  const handleExportSelectedJson = () => {
    if (selectedRows.length === 0) return;
    triggerDownload(
      JSON.stringify(selectedRows, null, 2),
      `panda-publish-selected-${todayStamp()}.json`,
      'application/json',
    );
    setNoticeMsg(`已导出选中记录 ${selectedRows.length} 条（JSON）。`);
  };

  if (!session.auth.user) {
    return (
      <section className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3 text-[13px]">
        <span className="text-[var(--ink-secondary)]">
          请先登录账号，以查阅小程序待发布队列、批准更新或导出 JSON / Excel 文件。
        </span>
        <button
          type="button"
          onClick={() => sessionStore.openLoginModal()}
          className="px-4 py-2 rounded-[6px] bg-[#1E3A5F] text-white font-semibold"
        >
          登录账号
        </button>
      </section>
    );
  }

  return (
    <div className="space-y-4 text-[13px]">
      {viewerOnly && (
        <div
          role="status"
          className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
        >
          只读账号仅支持查看待发布对比与下载导出 JSON / Excel；批准发布与退回按钮已锁定。
        </div>
      )}

      {/* Toolbar: status tabs + filters + exports */}
      <div className="space-y-3 rounded-2xl border border-[var(--border-hairline)] bg-white p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="发布状态筛选">
            {STATUS_TABS.map((tab) => {
              const active = statusFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-pressed={active}
                  onClick={() => {
                    if (statusFilter === tab.key) return;
                    setStatusFilter(tab.key);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] text-[12.5px] transition-colors ${
                    active
                      ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  {tab.label}
                  <span
                    className={`font-mono-num rounded-full px-1.5 text-[11.5px] ${
                      active ? 'bg-white text-[var(--ink-primary)]' : 'bg-[var(--surface-subtle)]'
                    }`}
                  >
                    {counts[tab.key]}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="relative flex-1 min-w-[200px]">
            <Search className="text-[var(--ink-secondary)] pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2" />
            <input
              type="search"
              aria-label="搜索待发布条目"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索熊猫姓名、谱系号、变更内容或来源名"
              className="h-9 w-full rounded-[6px] border border-[var(--border-hairline)] bg-white pl-8 pr-2.5 text-[12.5px]"
            />
          </label>
          <select
            aria-label="按属性筛选"
            value={categoryFilter}
            onChange={(event) => setCategoryFilter(event.target.value)}
            className="h-9 rounded-[6px] border border-[var(--border-hairline)] bg-white px-2.5 text-[12.5px] text-[var(--ink-primary)]"
          >
            <option value="all">全部属性</option>
            {Object.entries(CATEGORY_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="按入队方式筛选"
            value={originFilter}
            onChange={(event) => setOriginFilter(event.target.value)}
            className="h-9 rounded-[6px] border border-[var(--border-hairline)] bg-white px-2.5 text-[12.5px] text-[var(--ink-primary)]"
          >
            <option value="all">全部入队方式</option>
            {Object.entries(ORIGIN_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-3">
          <button
            type="button"
            disabled={selectedRows.length === 0}
            onClick={handleExportSelectedCsv}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[var(--border-hairline)] bg-white px-3 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="size-3.5" /> 导出选中记录 ({selectedRows.length} 条)
          </button>
          <button
            type="button"
            disabled={Boolean(downloadingFormat)}
            onClick={() => void handleExport('xlsx')}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-[#1E3A5F] px-3.5 text-[12.5px] font-semibold text-white hover:bg-[#16304F] disabled:opacity-50"
          >
            {downloadingFormat === 'xlsx' ? '正在导出 Excel…' : '导出全部待发布 Excel (.xlsx)'}
          </button>
          <details className="relative">
            <summary className="inline-flex h-9 cursor-pointer list-none items-center gap-1.5 rounded-[6px] border border-[var(--border-hairline)] bg-white px-3 text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]">
              更多导出 <ChevronDown className="size-3.5" />
            </summary>
            <div className="absolute right-0 z-30 mt-1 w-52 overflow-hidden rounded-[8px] border border-[var(--border-hairline)] bg-white shadow-lg">
              <button
                type="button"
                disabled={Boolean(downloadingFormat)}
                onClick={(event) => {
                  (event.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open');
                  void handleExport('json');
                }}
                className="block w-full px-3 py-2 text-left text-[12.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50"
              >
                {downloadingFormat === 'json' ? '正在导出 JSON…' : '导出全部待发布 JSON'}
              </button>
              <button
                type="button"
                disabled={selectedRows.length === 0}
                onClick={(event) => {
                  (event.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open');
                  handleExportSelectedJson();
                }}
                className="block w-full px-3 py-2 text-left text-[12.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                导出选中记录 JSON
              </button>
            </div>
          </details>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="px-3.5 py-2.5 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[var(--status-conflict)]"
        >
          {errorMsg}
          <button
            type="button"
            className="ml-3 underline underline-offset-2"
            onClick={() => setRefresh((value) => value + 1)}
          >
            刷新队列
          </button>
        </div>
      )}

      {noticeMsg && (
        <div
          role="status"
          className="px-3.5 py-2.5 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[var(--status-update)]"
        >
          {noticeMsg}
        </div>
      )}

      {!canWrite && selectablePending.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-[12.5px] text-[var(--ink-secondary)]">
          云端为只读演示环境：批量批准与退回已锁定，下方控件仅供查看。正式环境（本地）登录工作人员账号后可操作。
        </div>
      )}

      {selectablePending.length > 0 && (
        <div
          className={`sticky top-2 z-20 rounded-2xl border p-3 space-y-2.5 transition-colors ${
            selectedPending.length > 0
              ? 'border-[#1E3A5F] bg-[#F1F5F9] text-[#0F172A] shadow-xs'
              : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]'
          }${canWrite ? '' : ' pointer-events-none select-none opacity-55'}`}
          aria-disabled={!canWrite || undefined}
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-[12.5px] text-[var(--ink-primary)]">
                <input
                  type="checkbox"
                  aria-label="全选当前筛选的待审批条目"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  disabled={selectablePending.length === 0 || decisionBusy}
                />
                全选待审批
              </label>
              <span className="text-[12px] text-[var(--ink-secondary)]">
                已选 {selectedPending.length} 条 / 当前筛选待审批 {selectablePending.length} 条
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={selectedPending.length === 0 || decisionBusy}
                onClick={() => void handleBatchDecision('reject')}
                className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-[var(--border-hairline)] bg-white px-3 text-[12.5px] text-[var(--status-conflict)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Undo2 className="size-3.5" /> {batchBusy === 'reject' ? '批量退回中…' : '批量退回'}
              </button>
              <button
                type="button"
                disabled={selectedPending.length === 0 || decisionBusy}
                onClick={() => void handleBatchDecision('approve')}
                className="inline-flex h-8 items-center gap-1 rounded-[6px] bg-primary px-3.5 text-[12.5px] font-semibold text-primary-foreground hover:bg-[var(--pw-primary-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Check className="size-3.5" />{' '}
                {batchBusy === 'approve' ? '批量批准中…' : '批量批准同步小程序'}
              </button>
            </div>
          </div>
          <input
            type="text"
            aria-label="批量发布审核备注"
            value={batchNote}
            onChange={(event) => setBatchNote(event.target.value)}
            disabled={Boolean(batchBusy)}
            placeholder="可选：本次批量审核共用备注"
            className="h-8 w-full rounded-[6px] border border-[var(--border-hairline)] bg-white px-2.5 text-[12.5px] disabled:bg-[var(--surface-subtle)]"
          />
        </div>
      )}

      {loading ? (
        <p role="status" className="text-[var(--ink-secondary)]">
          正在加载待发布队列…
        </p>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-2xl border border-[var(--border-hairline)] p-8 text-center space-y-2.5 text-[var(--ink-secondary)]">
          <p>当前筛选条件下暂无可显示的待发布更新项</p>
          <div className="flex flex-wrap items-center justify-center gap-4 text-[12.5px]">
            <button
              type="button"
              onClick={() => onNavigate('intake', { tab: 'active' })}
              className="text-[var(--ink-primary)] underline underline-offset-2"
            >
              前往发起 AI 主动采集 →
            </button>
            <button
              type="button"
              onClick={() => onNavigate('review')}
              className="text-[var(--ink-primary)] underline underline-offset-2"
            >
              前往裁决待审冲突 →
            </button>
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-white">
          <p className="border-b border-[var(--border-hairline)] px-3.5 py-2 text-[12px] text-[var(--ink-secondary)]">
            已写入本地隔离库，人工批准后进入小程序同步清单。
          </p>
          <div className="w-full max-w-full overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-[12.5px]" data-publish-table>
              <thead>
                <tr className="bg-[var(--surface-subtle)] text-left text-[12px] text-[var(--ink-secondary)]">
                  <th className="w-10 px-3 py-2.5 font-medium">
                    <span className="sr-only">勾选</span>
                    <input
                      type="checkbox"
                      aria-label="全选当前筛选的待审批条目"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAll}
                      disabled={selectablePending.length === 0 || decisionBusy || !canWrite}
                      className={canWrite ? '' : 'cursor-not-allowed opacity-45'}
                    />
                  </th>
                  <th className="px-3 py-2.5 font-medium">熊猫</th>
                  <th className="px-3 py-2.5 font-medium">变更字段</th>
                  <th className="px-3 py-2.5 font-medium text-[#B91C1C]">原有信息</th>
                  <th className="px-3 py-2.5 font-medium text-[#15803D]">拟更新信息</th>
                  <th className="px-3 py-2.5 font-medium">变更原因</th>
                  <th className="px-3 py-2.5 font-medium">信息来源</th>
                  <th className="px-3 py-2.5 font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const beforeValue = baselineFor(item) || '暂无记录';
                  const afterValue = proposedFor(item) || '（点击查看详情）';
                  const reasonValue = changeReasonFor(item);
                  return (
                    <tr
                      key={item.id}
                      data-publish-item={item.id}
                      data-studbook={item.studbook_id ?? ''}
                      onClick={() => setDrawerId(item.id)}
                      className={`cursor-pointer border-t border-[var(--border-hairline)] align-middle transition-colors hover:bg-[var(--surface-hover)] ${
                        drawerId === item.id ? 'bg-[var(--surface-selected)]' : ''
                      }`}
                    >
                      <td className="px-3 py-3" onClick={(event) => event.stopPropagation()}>
                        {item.status === 'pending' && (
                          <input
                            type="checkbox"
                            aria-label={`选择待审批发布条目 ${item.panda_name} #${item.studbook_id ?? ''}`}
                            checked={selectedIds.includes(item.id)}
                            onChange={() => toggleSelection(item.id)}
                            disabled={Boolean(batchBusy) || !canWrite}
                            className={canWrite ? '' : 'cursor-not-allowed opacity-45'}
                          />
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className="font-semibold text-[var(--ink-primary)]">{item.panda_name}</span>
                        {item.studbook_id ? (
                          <span className="font-mono-num ml-1 text-[12px] text-[var(--ink-secondary)]">
                            #{item.studbook_id}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className="inline-flex rounded-[4px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[12px] text-[var(--ink-primary)]">
                          {fieldLabelFor(item)}
                        </span>
                      </td>
                      <td className="max-w-[230px] px-3 py-3" data-publish-before>
                        <span className="inline-block rounded-lg border border-[#FECACA]/80 bg-[#FEF2F2] px-2.5 py-1 text-[12px] leading-snug text-[#B91C1C] break-words">
                          {beforeValue}
                        </span>
                      </td>
                      <td className="max-w-[260px] px-3 py-3" data-publish-after>
                        <span className="inline-block rounded-lg border border-[#BBF7D0]/80 bg-[#F0FDF4] px-2.5 py-1 text-[12px] font-medium leading-snug text-[#15803D] break-words">
                          {afterValue}
                        </span>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap" data-publish-reason>
                        <span className="text-[12px] text-[var(--ink-primary)]">{reasonValue}</span>
                      </td>
                      <td className="max-w-[160px] px-3 py-3">
                        <div className="text-[12px] leading-snug text-[var(--ink-secondary)] break-words">
                          {item.source_name}
                        </div>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap" onClick={(event) => event.stopPropagation()}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={decisionBusy || !canWrite}
                                onClick={() => void handleDecision(item.id, 'approve')}
                                className="inline-flex h-7 items-center rounded-[6px] bg-primary px-2.5 text-[12px] font-semibold text-primary-foreground hover:bg-[var(--pw-primary-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {busyId === item.id ? '处理中…' : '批准'}
                              </button>
                              <button
                                type="button"
                                disabled={decisionBusy || !canWrite}
                                onClick={() => void handleDecision(item.id, 'reject')}
                                className="inline-flex h-7 items-center rounded-[6px] border border-[var(--border-hairline)] bg-white px-2.5 text-[12px] text-[var(--status-conflict)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                退回
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => setDrawerId(item.id)}
                            className="inline-flex h-7 items-center rounded-[6px] border border-[var(--border-hairline)] bg-white px-2.5 text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                          >
                            详情
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {drawerItem && (
        <div
          role="dialog"
          aria-label="发布条目详情"
          data-publish-drawer
          className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-[var(--border-hairline)] bg-white shadow-[0_0_40px_rgba(15,23,42,0.18)]"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-4 py-3">
            <div>
              <p className="text-[15px] font-semibold text-[#0F172A]">
                {drawerItem.panda_name}
                {drawerItem.studbook_id ? (
                  <span className="font-mono-num ml-1 text-[12px] text-[var(--ink-secondary)]">
                    #{drawerItem.studbook_id}
                  </span>
                ) : null}
              </p>
              <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
                {categoryLabel(drawerItem.category)} · {ORIGIN_LABELS[drawerItem.origin] ?? drawerItem.origin}
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭详情"
              onClick={() => setDrawerId(null)}
              className="rounded-full p-1.5 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5 text-[12.5px]">
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-3 space-y-1.5">
              {[
                { key: '隔离业务库', meta: businessStage(drawerItem) },
                { key: '人工发布审批', meta: approvalStage(drawerItem) },
                { key: '小程序同步', meta: miniprogramStage(drawerItem) },
              ].map((stage) => (
                <div key={stage.key} className="flex items-center justify-between gap-2">
                  <span className="text-[12px] text-[var(--ink-secondary)]">{stage.key}</span>
                  <StagePill label={stage.meta.label} tone={stage.meta.tone} />
                </div>
              ))}
            </div>

            <div className="rounded-xl border border-[var(--border-hairline)]">
              <p className="rounded-t-xl bg-[var(--surface-subtle)] px-3 py-2 text-[12px] font-medium text-[var(--ink-primary)]">
                本次实际变更字段对照
              </p>
              <div className="grid grid-cols-2 gap-2 p-3">
                <div className="rounded-lg bg-[var(--surface-subtle)] p-2.5">
                  <p className="text-[12px] text-[var(--ink-secondary)]">变更字段</p>
                  <p className="mt-0.5 text-[12.5px] font-medium text-[var(--ink-primary)]">
                    {fieldLabelFor(drawerItem)}
                  </p>
                </div>
                <div className="rounded-lg bg-[var(--surface-subtle)] p-2.5">
                  <p className="text-[12px] text-[var(--ink-secondary)]">变更原因</p>
                  <p className="mt-0.5 text-[12.5px] font-medium text-[var(--ink-primary)]">
                    {changeReasonFor(drawerItem)}
                  </p>
                </div>
                <div className="rounded-lg border border-[#FECACA]/80 bg-[#FEF2F2] p-2.5">
                  <p className="text-[12px] text-[#B91C1C]">原有信息</p>
                  <p className="mt-0.5 text-[12.5px] text-[#B91C1C]" data-baseline-field>
                    {baselineFor(drawerItem) || '暂无记录'}
                  </p>
                </div>
                <div className="rounded-lg border border-[#BBF7D0]/80 bg-[#F0FDF4] p-2.5">
                  <p className="text-[12px] text-[#15803D]">拟更新信息</p>
                  <p className="mt-0.5 text-[12.5px] font-medium text-[#15803D]" data-proposed-field>
                    {proposedFor(drawerItem) || '以来源原文为准'}
                  </p>
                </div>
                {drawerItem.structured_fields &&
                  Object.keys(drawerItem.structured_fields).length > 0 && (
                    <div className="col-span-2 flex flex-wrap gap-1 pt-0.5">
                      {Object.entries(drawerItem.structured_fields).map(([key, value]) =>
                        value == null || String(value).trim() === '' ? null : (
                          <span
                            key={key}
                            className="rounded-[4px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--ink-primary)]"
                          >
                            {getResearchFieldLabel(key)}：{String(value)}
                          </span>
                        ),
                      )}
                    </div>
                  )}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[12px] text-[var(--ink-secondary)]">信息来源</div>
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span className="text-[var(--ink-primary)]">{drawerItem.source_name}</span>
              </div>
              <a
                href={drawerItem.source_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 break-all font-mono-num text-[12px] text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)]"
              >
                <ExternalLink className="size-3.5 shrink-0" /> {drawerItem.source_url}
              </a>
            </div>

            <blockquote className="border-l-2 border-[var(--border-hairline)] pl-3 text-[12px] text-[var(--ink-secondary)]">
              原文原句：「{drawerItem.verbatim_quote}」
            </blockquote>

            <SemanticTimeBadges
              eventTime={drawerItem.event_time}
              validFrom={drawerItem.valid_from}
              publishedAt={drawerItem.published_at}
              publishedOn={drawerItem.published_on}
            />

            <StructuredFieldsTags fields={drawerItem.structured_fields} />

            <details className="rounded-xl border border-[var(--border-hairline)]">
              <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-[var(--ink-primary)]">
                查看完整原档案简介
              </summary>
              <div className="space-y-2 border-t border-[var(--border-hairline)] px-3 py-2.5">
                <div>
                  <p className="text-[12px] text-[var(--ink-secondary)]">更新前（原档案）</p>
                  <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-[var(--ink-secondary)]">
                    {drawerItem.before_summary || '暂无记录'}
                  </p>
                </div>
                <div>
                  <p className="text-[12px] text-[#1E3A5F]">合并后（拟采信）</p>
                  <p className="mt-0.5 whitespace-pre-wrap text-[12px] text-[var(--ink-primary)]">
                    {drawerItem.after_summary}
                  </p>
                </div>
              </div>
            </details>

            <div className="flex flex-wrap items-center gap-3 text-[12px]">
              {drawerItem.panda_id && (
                <button
                  type="button"
                  onClick={() => onNavigate('archive', { pandaId: drawerItem.panda_id ?? undefined })}
                  className="text-[var(--ink-primary)] underline underline-offset-2"
                >
                  查看完整档案 →
                </button>
              )}
              <a
                href="#/history"
                className="inline-flex items-center gap-1 text-[var(--ink-primary)] underline underline-offset-2"
              >
                <History className="size-3.5" /> 发布历史与回滚
              </a>
            </div>
          </div>

          {drawerItem.status === 'pending' ? (
            <div className="space-y-2 border-t border-[var(--border-hairline)] px-4 py-3">
              <input
                type="text"
                aria-label="发布审核备注"
                disabled={!canWrite || decisionBusy}
                value={notes[drawerItem.id] ?? ''}
                onChange={(event) =>
                  setNotes((prev) => ({ ...prev, [drawerItem.id]: event.target.value }))
                }
                placeholder={canWrite ? '可选：填写复核或发布说明' : '只读账号仅支持查看'}
                className="h-8 w-full rounded-[6px] border border-[var(--border-hairline)] px-2.5 text-[12.5px] disabled:bg-[var(--surface-subtle)]"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!canWrite || decisionBusy}
                  onClick={() => void handleDecision(drawerItem.id, 'reject')}
                  className="inline-flex h-9 flex-1 items-center justify-center rounded-[6px] border border-[var(--border-hairline)] bg-white text-[12.5px] text-[var(--status-conflict)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  退回
                </button>
                <button
                  type="button"
                  disabled={!canWrite || decisionBusy}
                  onClick={() => void handleDecision(drawerItem.id, 'approve')}
                  className="inline-flex h-9 flex-[2] items-center justify-center rounded-[6px] bg-primary text-[12.5px] font-semibold text-primary-foreground hover:bg-[var(--pw-primary-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyId === drawerItem.id ? '处理中…' : '批准发布到小程序'}
                </button>
              </div>
            </div>
          ) : (
            <div className="border-t border-[var(--border-hairline)] px-4 py-3 text-[12px] text-[var(--ink-secondary)]">
              审核人：{drawerItem.reviewed_by ?? '—'}
              {drawerItem.review_note ? ` · 备注：${drawerItem.review_note}` : ''}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
