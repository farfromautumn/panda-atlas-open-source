import React from 'react';
import { PanelLeftClose } from 'lucide-react';
import { countPendingConflicts, getEntryPrimaryStatus } from '../mocks/mockEntries';
import {
  BatchSummary,
  EntryFilterKey,
  MockEncyclopediaEntry,
} from '../types/verification';

interface EntrySidebarProps {
  batch: BatchSummary;
  entries: MockEncyclopediaEntry[];
  selectedEntryId: string;
  searchQuery: string;
  activeFilter: EntryFilterKey;
  confirmedCount: number;
  priorityMode: boolean;
  pendingRedlines: number;
  pendingConflicts: number;
  hasNextRisk: boolean;
  onTogglePriority: () => void;
  onNextRisk: () => void;
  onSelectEntry: (entryId: string) => void;
  onSearchChange: (q: string) => void;
  onFilterChange: (filter: EntryFilterKey) => void;
  onCollapse: () => void;
}

const FILTER_TABS: Array<{ key: EntryFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'conflict', label: '冲突' },
  { key: 'update', label: '更新' },
  { key: 'insufficient', label: '待核实' },
  { key: 'confirmed', label: '已确认' },
];

const ENTRY_STATUS_META: Record<
  'conflict' | 'update' | 'insufficient' | 'confirmed',
  { label: string; colorClass: string }
> = {
  conflict: { label: '冲突', colorClass: 'text-[var(--status-conflict)] font-medium' },
  update: { label: '更新', colorClass: 'text-[var(--status-update)] font-medium' },
  insufficient: { label: '待核实', colorClass: 'text-[var(--status-verify)] font-medium' },
  confirmed: { label: '已确认', colorClass: 'text-[var(--ink-secondary)]' },
};

export const EntrySidebar: React.FC<EntrySidebarProps> = ({
  batch,
  entries,
  selectedEntryId,
  searchQuery,
  activeFilter,
  confirmedCount,
  priorityMode,
  pendingRedlines,
  pendingConflicts,
  hasNextRisk,
  onTogglePriority,
  onNextRisk,
  onSelectEntry,
  onSearchChange,
  onFilterChange,
  onCollapse,
}) => {
  const progressPct =
    batch.totalEntries > 0
      ? Math.min(100, Math.round((confirmedCount / batch.totalEntries) * 100))
      : 0;

  return (
    <aside
      aria-label="条目导航侧栏"
      className="max-h-72 w-full shrink-0 bg-white border-b xl:h-full xl:max-h-none xl:w-[240px] xl:border-b-0 xl:border-r border-[var(--border-hairline)] flex flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between px-3.5 pt-2">
        <h2 className="text-sm font-semibold">台账条目</h2>
        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起条目列表"
          title="收起条目列表"
          className="rounded p-1.5 text-slate-600 hover:bg-slate-100"
        >
          <PanelLeftClose className="size-4" />
        </button>
      </div>

      {/* Single-Line Batch Progress */}
      <div className="px-3.5 py-2 border-b border-[var(--border-hairline)] shrink-0">
        <div className="flex items-baseline justify-between gap-2 mb-1">
          <span className="text-[12px] font-medium text-[var(--ink-primary)] truncate">
            {batch.title}
          </span>
          <span className="font-mono-num text-xs text-[var(--ink-secondary)] shrink-0">
            {confirmedCount}/{batch.totalEntries}
          </span>
        </div>
        <div className="w-full h-[2px] bg-[var(--border-hairline)] overflow-hidden">
          <div
            className="h-full bg-[var(--ink-primary)] transition-all duration-200"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {/* Compact Priority Queue Summary */}
      <section
        aria-label="优先待处理队列"
        className="px-3.5 py-2 space-y-1 text-xs border-b border-[var(--border-hairline)] shrink-0"
      >
        <div className="flex items-center justify-between text-[var(--ink-secondary)]">
          <span>
            红线 <strong className="font-mono-num text-[var(--status-conflict)]">{pendingRedlines}</strong>
            {' · '}
            冲突 <strong className="font-mono-num text-[var(--ink-primary)]">{pendingConflicts}</strong>
          </span>
          <button
            type="button"
            aria-pressed={priorityMode}
            onClick={onTogglePriority}
            title="红线 > 冲突 > 更新 > 待考 > 无变化"
            className={`px-1.5 py-0.5 rounded-[3px] border text-xs transition-colors ${
              priorityMode
                ? 'border-[var(--ink-primary)] text-[var(--ink-primary)] font-medium'
                : 'border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
            }`}
          >
            {priorityMode ? '高危优先' : '默认排序'}
          </button>
        </div>
        {hasNextRisk && (
          <button
            type="button"
            onClick={onNextRisk}
            className="block text-[var(--ink-primary)] underline underline-offset-2 hover:opacity-80"
          >
            跳至下一条高危冲突 →
          </button>
        )}
      </section>

      {/* Plain Search & Borderless Filter Tabs */}
      <div className="px-3 pt-2 pb-1.5 space-y-1.5 shrink-0">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="搜索条目"
          aria-label="搜索条目"
          className="w-full h-8 px-2.5 text-[12.5px] bg-white border border-[var(--border-hairline)] rounded-[4px] text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)] focus:border-[var(--ink-primary)] focus:outline-none transition-colors"
        />

        <div className="flex flex-wrap items-center justify-between gap-0.5">
          {FILTER_TABS.map((tab) => {
            const active = activeFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => onFilterChange(tab.key)}
                className={`px-1.5 py-0.5 rounded-[4px] text-xs whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Entry List */}
      <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-0.5" role="listbox" aria-label="百科条目列表">
        {entries.length === 0 ? (
          <div className="px-3 py-6 text-center text-[12.5px] text-[var(--ink-secondary)]">
            没有匹配的条目
          </div>
        ) : (
          entries.map((entry) => {
            const selected = entry.id === selectedEntryId;
            const status = getEntryPrimaryStatus(entry);
            const meta = ENTRY_STATUS_META[status];
            const entryConflicts = countPendingConflicts(entry);
            const statusLabel =
              status === 'conflict' && entryConflicts > 1
                ? `${entryConflicts} 冲突`
                : meta.label;

            return (
              <button
                key={entry.id}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => onSelectEntry(entry.id)}
                className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[4px] text-left transition-colors ${
                  selected
                    ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                    : 'text-[var(--ink-primary)] hover:bg-[var(--surface-subtle)]'
                }`}
              >
                <span className="text-[13px] truncate">{entry.name}</span>
                <span className={`text-xs whitespace-nowrap shrink-0 ${meta.colorClass}`}>
                  {statusLabel}
                </span>
              </button>
            );
          })
        )}
      </div>

    </aside>
  );
};
