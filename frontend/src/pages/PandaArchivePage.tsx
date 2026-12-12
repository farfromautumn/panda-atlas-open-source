import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminPageHeader, AdminShell } from '../components/admin/AdminShell';
import {
  AgentTraceDetails,
  CATEGORY_LABELS,
  CONFLICT_TYPE_LABELS,
  cleanAnalysisReason,
} from '../components/ResearchConflictsView';
import {
  formatResearchDateTime,
  getResearchFieldLabel,
} from '../components/ResearchMetadataBadges';
import { ApiClientError } from '../services/httpWorkbenchRepository';
import { copilotStore } from '../services/copilotStore';
import { researchApi } from '../services/researchApi';
import {
  canAccessOfficialScope,
  canWriteReviewActions,
  isViewerRole,
  sessionStore,
  useSessionStore,
} from '../services/sessionStore';
import {
  LibraryPanda,
  LibraryPandaActorType,
  LibraryPandaVersionAction,
  LibraryPandaVersionRecord,
  NavigateOptions,
  ResearchReviewCard,
  WorkbenchRoute,
} from '../types/verification';

interface PandaArchivePageProps {
  initialPandaId?: string;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

type ArchiveFilterKey = 'all' | 'conflict' | 'recent' | 'normal';

const FILTER_TABS: Array<{ key: ArchiveFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'conflict', label: '有冲突' },
  { key: 'recent', label: '近期更新' },
  { key: 'normal', label: '正常' },
];

const ACTOR_LABELS: Record<LibraryPandaActorType, string> = {
  system: '系统自动',
  human: '人工操作',
  rollback: '人工回滚',
  seed: '基准种子',
};

const VERSION_ACTION_LABELS: Record<LibraryPandaVersionAction, string> = {
  seed: '初始基线',
  auto_applied: '自动无冲突写入',
  conflict_resolved: '冲突人工裁决写入',
  manual_edit: '人工编辑',
  rollback: '版本回滚',
  baseline_rebuild: '历史底库重建',
};

const ARCHIVE_FIELD_LABELS: Record<string, string> = {
  base_summary: '档案简介',
  birth_place: '出生地',
  birthplace_legacy_id: '出生地编号',
  die_time: '去世日期',
  death_date: '去世日期',
  birth_date: '出生日期',
  gender_zh: '性别',
  location_zh: '现居地',
  current_location: '现居地',
  transfer_date: '迁移日期',
  events: '生平事件',
  subject_anchored: '已关联单一档案',
  unlisted_individual_candidate: '疑似未收录新个体',
  offspring_birth_year: '子代出生年份',
  offspring_gender: '子代性别',
};

function humanizeArchiveText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = raw
    .replace(/system\/active_research/g, 'AI 主动采集自动更新')
    .replace(/system\/baseline_rebuild/g, '系统自动整理')
    .replace(/baseline_rebuild/g, '历史底库重建')
    .replace(/panda_community\.sql/g, '历史底库导入')
    .replace(/\bItem\s*\d+\b/gi, '历史批次')
    .replace(/\bfemale\b/gi, '雌性')
    .replace(/\bmale\b/gi, '雄性');
  for (const [key, label] of Object.entries(ARCHIVE_FIELD_LABELS)) {
    text = text.replaceAll(key, label);
  }
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:panda|fact|conf|run)_[0-9a-f]{6,}(?![A-Za-z0-9_])/gi,
    '相关记录',
  );
  return text.replace(/[，,]\s*[，,]/g, '，').replace(/\s+/g, ' ').trim();
}

function actorDisplay(rec: LibraryPandaVersionRecord): string {
  const base = ACTOR_LABELS[rec.actor_type] ?? rec.actor_type;
  if (rec.actor_id?.includes('baseline_rebuild')) return '系统自动整理';
  if (!rec.actor_id || rec.actor_id === rec.actor_type) return base;
  return `${base} · ${humanizeArchiveText(rec.actor_id)}`;
}

interface EditFormState {
  name: string;
  studbook_id: string;
  gender: string;
  birth_date: string;
  current_location: string;
  aliases: string;
  summary: string;
}

function pandaStatusLabel(
  panda: LibraryPanda,
  conflictCount: number,
): { label: string; className: string } | null {
  if (conflictCount > 0) {
    return { label: '冲突', className: 'text-[var(--status-conflict)]' };
  }
  if (panda.is_auto_updated_recently) {
    return { label: '近期更新', className: 'text-[var(--status-update)]' };
  }
  return null;
}

export const PandaArchivePage: React.FC<PandaArchivePageProps> = ({
  initialPandaId,
  onNavigate,
}) => {
  const session = useSessionStore();
  const canWrite = !session.health?.mirrorReadOnly && canWriteReviewActions(session.auth.user);
  const viewerOnly = isViewerRole(session.auth.user);

  const [pandas, setPandas] = useState<LibraryPanda[]>([]);
  const [pendingCards, setPendingCards] = useState<ResearchReviewCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<ArchiveFilterKey>('all');
  const [selectedId, setSelectedId] = useState('');
  const appliedInitialPandaRef = useRef<string | null>(null);

  const [versions, setVersions] = useState<LibraryPandaVersionRecord[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [evidenceRailOpen, setEvidenceRailOpen] = useState(false);

  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<EditFormState | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const [rollbackTargetVersion, setRollbackTargetVersion] = useState<number | null>(null);
  const [rollbackReason, setRollbackReason] = useState('');
  const [submittingRollback, setSubmittingRollback] = useState(false);

  const loadArchive = useCallback(async () => {
    if (!canAccessOfficialScope(session.auth.user)) {
      setPandas([]);
      setPendingCards([]);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [loadedPandas, loadedCards] = await Promise.all([
        researchApi.listLibraryPandas(),
        researchApi.listReviewCards('pending').catch(() => [] as ResearchReviewCard[]),
      ]);
      setPandas(loadedPandas);
      setPendingCards(loadedCards);
      setSelectedId((prev) =>
        loadedPandas.some((p) => p.id === prev) ? prev : loadedPandas[0]?.id ?? '',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载熊猫档案库失败。');
    } finally {
      setLoading(false);
    }
  }, [session.auth.user]);

  useEffect(() => {
    void loadArchive();
  }, [loadArchive]);

  useEffect(() => {
    if (!initialPandaId || appliedInitialPandaRef.current === initialPandaId) return;
    if (pandas.some((p) => p.id === initialPandaId)) {
      appliedInitialPandaRef.current = initialPandaId;
      setSelectedId(initialPandaId);
    }
  }, [initialPandaId, pandas]);

  const cardsByPanda = useMemo(() => {
    const map = new Map<string, ResearchReviewCard[]>();
    for (const card of pendingCards) {
      const ids = new Set<string>();
      if (card.panda_id) ids.add(card.panda_id);
      for (const baseline of card.candidate_baselines ?? []) {
        if (baseline.id) ids.add(baseline.id);
      }
      for (const id of ids) {
        const list = map.get(id) ?? [];
        list.push(card);
        map.set(id, list);
      }
    }
    return map;
  }, [pendingCards]);

  const filteredPandas = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return pandas.filter((panda) => {
      if (q) {
        const haystack = [panda.name, panda.studbook_id ?? '', ...panda.aliases]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      const conflictCount = cardsByPanda.get(panda.id)?.length ?? 0;
      if (filter === 'conflict') return conflictCount > 0;
      if (filter === 'recent') return Boolean(panda.is_auto_updated_recently);
      if (filter === 'normal') {
        return conflictCount === 0 && !panda.is_auto_updated_recently;
      }
      return true;
    });
  }, [pandas, searchQuery, filter, cardsByPanda]);

  const currentPanda = useMemo(
    () => pandas.find((p) => p.id === selectedId) ?? pandas[0] ?? null,
    [pandas, selectedId],
  );
  const relatedCards = currentPanda ? cardsByPanda.get(currentPanda.id) ?? [] : [];

  const duplicateKeyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const panda of pandas) {
      const key = `${panda.name}|${panda.studbook_id ?? ''}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [pandas]);

  useEffect(() => {
    if (filteredPandas.length === 0) return;
    if (!filteredPandas.some((panda) => panda.id === selectedId)) {
      setSelectedId(filteredPandas[0].id);
    }
  }, [filteredPandas, selectedId]);

  const loadVersions = useCallback(async (pandaId: string) => {
    if (!pandaId) {
      setVersions([]);
      return;
    }
    setLoadingVersions(true);
    try {
      const list = await researchApi.listLibraryPandaVersions(pandaId);
      setVersions(list);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载版本历史失败。');
      setVersions([]);
    } finally {
      setLoadingVersions(false);
    }
  }, []);

  useEffect(() => {
    setEditing(false);
    setEditForm(null);
    setRollbackTargetVersion(null);
    setRollbackReason('');
    if (currentPanda?.id) {
      void loadVersions(currentPanda.id);
    } else {
      setVersions([]);
    }
  }, [currentPanda?.id, loadVersions]);

  useEffect(() => {
    if (!currentPanda) {
      copilotStore.setPandaContext(null, null);
      return;
    }
    copilotStore.setPandaContext(
      currentPanda.id,
      `${currentPanda.name}${currentPanda.studbook_id ? ` #${currentPanda.studbook_id}` : ''}`,
    );
  }, [currentPanda?.id, currentPanda?.name, currentPanda?.studbook_id]);

  useEffect(
    () => () => {
      copilotStore.setPandaContext(null, null);
    },
    [],
  );

  const handleRefresh = async () => {
    setNoticeMsg(null);
    await loadArchive();
    if (currentPanda?.id) {
      await loadVersions(currentPanda.id);
    }
  };

  const openEditForm = () => {
    if (!currentPanda) return;
    setEditForm({
      name: currentPanda.name,
      studbook_id: currentPanda.studbook_id ?? '',
      gender: currentPanda.gender ?? '',
      birth_date: currentPanda.birth_date ?? '',
      current_location: currentPanda.current_location ?? '',
      aliases: currentPanda.aliases.join('、'),
      summary: currentPanda.summary,
    });
    setEditing(true);
    setErrorMsg(null);
    setNoticeMsg(null);
  };

  const handleSaveEdit = async () => {
    if (!currentPanda || !editForm || !canWrite || savingEdit) return;
    if (!editForm.name.trim() || !editForm.summary.trim()) {
      setErrorMsg('名称与档案简介不能为空。');
      return;
    }
    setSavingEdit(true);
    setErrorMsg(null);
    try {
      await researchApi.updateLibraryPanda(currentPanda.id, {
        name: editForm.name.trim(),
        studbook_id: editForm.studbook_id.trim() || null,
        gender: editForm.gender.trim() || null,
        birth_date: editForm.birth_date.trim() || null,
        current_location: editForm.current_location.trim() || null,
        aliases: editForm.aliases
          .split(/[、,，;；\s]+/)
          .map((alias) => alias.trim())
          .filter(Boolean),
        summary: editForm.summary.trim(),
      });
      setEditing(false);
      setEditForm(null);
      setNoticeMsg('已保存档案简介与基础字段，版本历史已同步更新。');
      await loadArchive();
      await loadVersions(currentPanda.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存档案字段失败。');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmRollback = async (targetVersion: number) => {
    if (!currentPanda || !canWrite || submittingRollback) return;
    if (!rollbackReason.trim()) {
      setErrorMsg('请填写回滚原因后再提交。');
      return;
    }
    setSubmittingRollback(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await researchApi.rollbackLibraryPanda(currentPanda.id, {
        target_version: targetVersion,
        expected_current_version: currentPanda.version,
        reason: rollbackReason.trim(),
      });
      setRollbackTargetVersion(null);
      setRollbackReason('');
      setNoticeMsg(
        `已成功回滚至 v${targetVersion}，当前最新版本号为 v${res.panda.version}（已生成不可变回滚留痕）。`,
      );
      await loadArchive();
      await loadVersions(currentPanda.id);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 409 || err.code === 'version_conflict')) {
        setErrorMsg(`${err.message} 请点「刷新」读取最新版本后重试。`);
      } else {
        setErrorMsg(err instanceof Error ? err.message : '执行版本回滚失败。');
      }
    } finally {
      setSubmittingRollback(false);
    }
  };

  const railEvidences = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{
      key: string;
      sourceName: string;
      sourceUrl: string | null;
      quote: string;
      date: string | null;
    }> = [];
    for (const version of versions) {
      for (const ref of version.evidence_refs) {
        const key = `${ref.source_url}|${ref.verbatim_quote}`;
        if (seen.has(key) || !ref.verbatim_quote) continue;
        seen.add(key);
        items.push({
          key: `v${version.version}-${items.length}`,
          sourceName: ref.source_name,
          sourceUrl: ref.source_url || null,
          quote: ref.verbatim_quote,
          date: ref.published_at ?? ref.published_on ?? null,
        });
      }
    }
    for (const card of relatedCards) {
      for (const ev of card.competing_evidences) {
        const key = `${ev.source_url}|${ev.verbatim_quote}`;
        if (seen.has(key) || !ev.verbatim_quote) continue;
        seen.add(key);
        items.push({
          key: `c${card.id}-${items.length}`,
          sourceName: ev.source_name,
          sourceUrl: ev.source_url || null,
          quote: ev.verbatim_quote,
          date: ev.published_on ?? ev.observed_on ?? null,
        });
      }
    }
    return items;
  }, [versions, relatedCards]);

  const sortedVersions = useMemo(
    () => [...versions].sort((a, b) => b.version - a.version),
    [versions],
  );

  useEffect(() => {
    if (evidenceRailOpen && railEvidences.length === 0) {
      setEvidenceRailOpen(false);
    }
  }, [evidenceRailOpen, railEvidences.length]);

  return (
    <AdminShell active="archive" onNavigate={onNavigate}>
      <AdminPageHeader title="熊猫档案库" />

      {!canAccessOfficialScope(session.auth.user) ? (
        <section className="flex items-center justify-center p-6 text-[13px]">
          <div className="max-w-[460px] text-center space-y-3">
            <h2 className="text-[15px] font-semibold">请先登录以查看熊猫档案库</h2>
            <p className="text-[var(--ink-secondary)] leading-relaxed">
              支持管理员、审核员与只读账号查看 904 个体档案、简介与版本演进；评委或外部核验请使用只读账号登录。
            </p>
            <button
              type="button"
              onClick={() => sessionStore.openLoginModal()}
              className="px-4 py-2 rounded-[4px] bg-primary text-white font-medium"
            >
              登录工作台账号
            </button>
          </div>
        </section>
      ) : (
        <section className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-slate-200 text-[13px] lg:h-[70dvh] lg:min-h-[32rem] lg:flex-row">
          {/* Left: 904-archive search rail */}
          <aside
            aria-label="个体档案检索"
            className="max-h-72 shrink-0 border-b lg:h-full lg:max-h-none lg:w-[260px] lg:border-b-0 lg:border-r border-[var(--border-hairline)] flex flex-col overflow-hidden bg-white"
          >
            <div className="p-3 border-b border-[var(--border-hairline)] space-y-2 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  个体档案 ({filteredPandas.length}/{pandas.length})
                </span>
                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline underline-offset-2"
                >
                  刷新
                </button>
              </div>
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索名称 / 谱系号 / 别名..."
                aria-label="搜索个体档案"
                className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[12.5px] focus:border-[var(--ink-primary)] focus:outline-none"
              />
              <div className="flex flex-wrap items-center gap-1">
                {FILTER_TABS.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setFilter(tab.key)}
                    className={`px-2 py-1 rounded-full text-[11.5px] border transition-colors ${
                      filter === tab.key
                        ? 'border-[var(--ink-primary)] bg-[var(--surface-selected)] text-[var(--ink-primary)] font-medium'
                        : 'border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <div
              className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]"
              role="listbox"
              aria-label="个体档案列表"
            >
              {loading ? (
                <p className="p-4 text-[var(--ink-secondary)]">正在加载 904 个体档案…</p>
              ) : filteredPandas.length === 0 ? (
                <p className="p-4 text-[var(--ink-secondary)]">
                  当前筛选条件下暂无个体档案。
                </p>
              ) : (
                filteredPandas.map((panda) => {
                  const selected = currentPanda?.id === panda.id;
                  const conflictCount = cardsByPanda.get(panda.id)?.length ?? 0;
                  const status = pandaStatusLabel(panda, conflictCount);
                  return (
                    <button
                      key={panda.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        setSelectedId(panda.id);
                        setNoticeMsg(null);
                      }}
                      className={`w-full px-3 py-2.5 text-left transition-colors ${
                        selected
                          ? 'bg-[var(--surface-selected)]'
                          : 'hover:bg-[var(--surface-subtle)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--ink-primary)] truncate">
                          {panda.name}
                          {panda.studbook_id ? (
                            <span className="ml-1.5 font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                              #{panda.studbook_id}
                            </span>
                          ) : null}
                        </span>
                        {status && (
                          <span className={`text-xs shrink-0 font-medium ${status.className}`}>
                            {status.label}
                          </span>
                        )}
                      </div>
                      {panda.aliases.length > 0 && (
                        <div className="text-[11.5px] text-[var(--ink-secondary)] truncate">
                          别名：{panda.aliases.join('、')}
                        </div>
                      )}
                      {(duplicateKeyCounts.get(`${panda.name}|${panda.studbook_id ?? ''}`) ?? 0) > 1 && (
                        <div className="text-xs text-[var(--ink-secondary)] truncate">
                          {[
                            panda.birth_date ? `出生 ${panda.birth_date.slice(0, 4)}年` : null,
                            panda.gender,
                            panda.current_location,
                          ]
                            .filter(Boolean)
                            .join(' · ') || '历史重复档案'}
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Middle: single-panda archive detail */}
          <div className="min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6 lg:h-full">
            <div className="max-w-[880px] mx-auto space-y-5">
              {/* Breadcrumb + actions */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <nav aria-label="面包屑" className="text-[12.5px] text-[var(--ink-secondary)]">
                  <button
                    type="button"
                    onClick={() => onNavigate('archive')}
                    className="hover:text-[var(--ink-primary)] underline underline-offset-2"
                  >
                    熊猫档案库
                  </button>
                  <span className="mx-1.5">/</span>
                  <span className="text-[var(--ink-primary)] font-medium">
                    {currentPanda
                      ? `${currentPanda.name}${currentPanda.studbook_id ? `（#${currentPanda.studbook_id}）` : ''}`
                      : '未选择个体'}
                  </span>
                </nav>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRefresh()}
                    className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                  >
                    刷新
                  </button>
                  {railEvidences.length > 0 && (
                    <button
                      type="button"
                      aria-pressed={evidenceRailOpen}
                      onClick={() => setEvidenceRailOpen((prev) => !prev)}
                      className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                    >
                      {evidenceRailOpen
                        ? '收起外部引用原文'
                        : `查看外部引用原文（${railEvidences.length}）`}
                    </button>
                  )}
                </div>
              </div>

              {viewerOnly && (
                <div
                  role="status"
                  className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
                >
                  只读账号仅支持查看档案、简介与版本历史；编辑与回滚操作已隐藏。
                </div>
              )}

              {errorMsg && (
                <div
                  role="alert"
                  className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]"
                >
                  {errorMsg}
                </div>
              )}

              {noticeMsg && (
                <div
                  role="status"
                  className="px-3.5 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-update)]"
                >
                  {noticeMsg}
                </div>
              )}

              {!currentPanda ? (
                <div className="p-8 border border-[var(--border-hairline)] rounded-[6px] text-center text-[var(--ink-secondary)]">
                  {loading ? '正在加载个体档案…' : '请在左侧选择一只大熊猫查看档案详情。'}
                </div>
              ) : (
                <>
                  {/* Header identity */}
                  <div className="pb-4 border-b border-[var(--border-hairline)] space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <h2 className="text-[21px] font-semibold leading-tight">
                        {currentPanda.name}
                      </h2>
                      {currentPanda.studbook_id && (
                        <span className="font-mono-num text-[13px] text-[var(--ink-secondary)]">
                          #{currentPanda.studbook_id}
                        </span>
                      )}
                      <span className="px-2 py-0.5 rounded-[3px] border border-[var(--ink-primary)] bg-white font-mono-num text-[11.5px] font-semibold">
                        v{currentPanda.version}
                      </span>
                      {currentPanda.is_auto_updated_recently && (
                        <span className="text-[11.5px] font-medium text-[var(--status-update)]">
                          近期自动更新
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[var(--ink-secondary)]">
                      {currentPanda.aliases.length > 0 && (
                        <span>别名：{currentPanda.aliases.join('、')}</span>
                      )}
                      <span className="font-mono-num">
                        更新于 {formatResearchDateTime(currentPanda.updated_at)}
                      </span>
                    </div>
                  </div>

                  {/* 档案简介 */}
                  <section
                    aria-label="档案简介"
                    className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-[14px] font-semibold">档案简介</h3>
                      {canWrite && !editing && (
                        <button
                          type="button"
                          onClick={openEditForm}
                          className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                        >
                          编辑简介与基础字段
                        </button>
                      )}
                    </div>

                    {editing && editForm ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              名称（必填）
                            </span>
                            <input
                              type="text"
                              value={editForm.name}
                              onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px]"
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              谱系号
                            </span>
                            <input
                              type="text"
                              value={editForm.studbook_id}
                              onChange={(e) =>
                                setEditForm({ ...editForm, studbook_id: e.target.value })
                              }
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px] font-mono-num"
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              性别
                            </span>
                            <input
                              type="text"
                              value={editForm.gender}
                              onChange={(e) => setEditForm({ ...editForm, gender: e.target.value })}
                              placeholder="如：雌性 / 雄性"
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px]"
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              出生日期
                            </span>
                            <input
                              type="text"
                              value={editForm.birth_date}
                              onChange={(e) =>
                                setEditForm({ ...editForm, birth_date: e.target.value })
                              }
                              placeholder="如：2015-08-16"
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px] font-mono-num"
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              现居地
                            </span>
                            <input
                              type="text"
                              value={editForm.current_location}
                              onChange={(e) =>
                                setEditForm({ ...editForm, current_location: e.target.value })
                              }
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px]"
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                              别名（用顿号或逗号分隔）
                            </span>
                            <input
                              type="text"
                              value={editForm.aliases}
                              onChange={(e) => setEditForm({ ...editForm, aliases: e.target.value })}
                              className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px]"
                            />
                          </label>
                        </div>
                        <label className="block space-y-1">
                          <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                            档案简介（必填）
                          </span>
                          <textarea
                            rows={5}
                            value={editForm.summary}
                            onChange={(e) => setEditForm({ ...editForm, summary: e.target.value })}
                            className="w-full px-3 py-2 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px] leading-relaxed resize-y"
                          />
                        </label>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={savingEdit}
                            onClick={() => {
                              setEditing(false);
                              setEditForm(null);
                            }}
                            className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)]"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={savingEdit}
                            onClick={() => void handleSaveEdit()}
                            className="h-8 px-3.5 rounded-[4px] bg-primary text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50"
                          >
                            {savingEdit ? '正在保存…' : '保存并生成新版本'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-[13px] leading-relaxed whitespace-pre-wrap">
                          {currentPanda.summary || '暂无档案简介。'}
                        </p>
                        <div className="grid grid-cols-2 xl:grid-cols-4 gap-3 pt-1">
                          {[
                            { label: '性别', value: currentPanda.gender },
                            { label: '出生日期', value: currentPanda.birth_date },
                            { label: '现居地', value: currentPanda.current_location },
                            {
                              label: '谱系号与别名',
                              value: [
                                currentPanda.studbook_id ? `#${currentPanda.studbook_id}` : null,
                                currentPanda.aliases.length > 0
                                  ? currentPanda.aliases.join('、')
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · '),
                            },
                          ].map((item) => (
                            <div
                              key={item.label}
                              className="p-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] space-y-0.5"
                            >
                              <div className="text-xs text-[var(--ink-secondary)]">
                                {item.label}
                              </div>
                              <div className="text-[12.5px] font-medium break-words">
                                {item.value || '—'}
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}

                    {/* 版本历史与回滚（按需展开） */}
                    <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
                      <summary className="cursor-pointer px-3.5 py-2.5 text-[12.5px] font-medium hover:bg-[var(--surface-hover)] rounded-[5px]">
                        版本历史与回滚（{versions.length} 个不可变版本）
                      </summary>
                      <div className="border-t border-[var(--border-hairline)] p-3.5 space-y-3">
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--ink-secondary)]">
                          {currentPanda.legacy_panda_id != null && (
                            <span className="font-mono-num">
                              原库编号 {currentPanda.legacy_panda_id}
                            </span>
                          )}
                          <span className="font-mono-num">
                            更新时间 {formatResearchDateTime(currentPanda.updated_at)}
                          </span>
                          {currentPanda.last_source_url && (
                            <span className="truncate">最近来源已记录</span>
                          )}
                        </div>
                        {loadingVersions ? (
                          <p className="text-[var(--ink-secondary)]">正在加载版本历史…</p>
                        ) : sortedVersions.length === 0 ? (
                          <p className="text-[var(--ink-secondary)]">暂无版本变更记录。</p>
                        ) : (
                          sortedVersions.map((rec) => {
                            const isCurrent = currentPanda.version === rec.version;
                            const isRollingBackThis = rollbackTargetVersion === rec.version;
                            return (
                              <article
                                key={rec.id}
                                className={`p-3.5 border rounded-[5px] space-y-2 ${
                                  isCurrent
                                    ? 'border-[var(--ink-primary)]'
                                    : 'border-[var(--border-hairline)]'
                                }`}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono-num text-[13px] font-semibold">
                                      v{rec.version}
                                    </span>
                                    {isCurrent && (
                                      <span className="px-1.5 py-0.5 rounded-[3px] bg-primary text-white text-xs">
                                        当前版本
                                      </span>
                                    )}
                                    <span className="text-[12px] font-medium">
                                      {VERSION_ACTION_LABELS[rec.action] ?? rec.action}
                                    </span>
                                    <span className="text-[11.5px] text-[var(--ink-secondary)]">
                                      {actorDisplay(rec)}
                                    </span>
                                    {rec.rolled_back_from_version != null && (
                                      <span className="font-mono-num text-[11.5px] text-[var(--status-verify)]">
                                        （回滚自 v{rec.rolled_back_from_version}）
                                      </span>
                                    )}
                                  </div>
                                  <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                                    {formatResearchDateTime(rec.created_at)}
                                  </span>
                                </div>
                                {rec.changed_fields.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                                    <span className="text-[var(--ink-secondary)]">变更字段：</span>
                                    {rec.changed_fields.map((field) => (
                                      <span
                                        key={field}
                                        className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)]"
                                      >
                                        {getResearchFieldLabel(field)}
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {rec.reason && (
                                  <p className="text-[12px] text-[var(--ink-secondary)]">
                                    变更/回滚说明：{humanizeArchiveText(rec.reason)}
                                  </p>
                                )}
                                {!isCurrent && canWrite && (
                                  <div className="pt-2 border-t border-[var(--border-hairline)]">
                                    {isRollingBackThis ? (
                                      <div className="space-y-2">
                                        <input
                                          type="text"
                                          aria-label={`回滚至 v${rec.version} 原因`}
                                          value={rollbackReason}
                                          onChange={(e) => setRollbackReason(e.target.value)}
                                          placeholder={`填写回滚至 v${rec.version} 的原因（必填）`}
                                          className="w-full h-8 px-2.5 border border-[var(--border-hairline)] rounded-[4px] text-[12.5px]"
                                        />
                                        <div className="flex items-center justify-end gap-2">
                                          <button
                                            type="button"
                                            disabled={submittingRollback}
                                            onClick={() => {
                                              setRollbackTargetVersion(null);
                                              setRollbackReason('');
                                            }}
                                            className="h-8 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)]"
                                          >
                                            取消
                                          </button>
                                          <button
                                            type="button"
                                            disabled={submittingRollback}
                                            onClick={() => void handleConfirmRollback(rec.version)}
                                            className="h-8 px-3.5 rounded-[4px] bg-primary text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50"
                                          >
                                            {submittingRollback
                                              ? '正在回滚…'
                                              : `确认回滚至 v${rec.version}`}
                                          </button>
                                        </div>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setRollbackTargetVersion(rec.version);
                                          setRollbackReason('');
                                          setErrorMsg(null);
                                        }}
                                        className="px-3 py-1 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                                      >
                                        回滚至 v{rec.version}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </article>
                            );
                          })
                        )}
                      </div>
                    </details>
                  </section>

                  {/* 关联冲突与核验状态 */}
                  <section aria-label="关联冲突与核验状态" className="space-y-2.5">
                    <h3 className="text-[14px] font-semibold">
                      关联冲突与核验状态（{relatedCards.length} 条待裁决）
                    </h3>
                    {relatedCards.length === 0 ? (
                      <p className="text-[12.5px] text-[var(--ink-secondary)]">
                        该个体当前没有待裁决的关联冲突。
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {relatedCards.map((card) => (
                          <article
                            key={card.id}
                            className="p-3.5 border border-[var(--border-hairline)] rounded-[5px] bg-white space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                                <span className="font-medium">
                                  {CATEGORY_LABELS[card.category] ?? card.category}
                                </span>
                                <span className="text-[var(--ink-secondary)]">
                                  {CONFLICT_TYPE_LABELS[card.conflict_type] ?? card.conflict_type}
                                </span>
                                <span className="text-[11.5px] font-medium text-[var(--status-verify)]">
                                  待裁决
                                </span>
                                {card.rechecked_at && (
                                  <span className="font-mono-num text-xs text-[var(--ink-secondary)]">
                                    最近补检 {formatResearchDateTime(card.rechecked_at)}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => onNavigate('review', { conflictId: card.id })}
                                className="h-8 px-3 rounded-[4px] bg-primary text-white text-[12px] font-medium hover:opacity-90"
                              >
                                前往冲突裁决 →
                              </button>
                            </div>
                            <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                              {cleanAnalysisReason(card.review_brief?.summary || card.analysis_reason)}
                            </p>
                            {card.agent_trace && <AgentTraceDetails trace={card.agent_trace} />}
                          </article>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* 版本演进与来源追溯时间轴 */}
                  <section aria-label="版本演进与来源追溯时间轴" className="space-y-2.5 pb-8">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-[14px] font-semibold">版本演进与来源追溯时间轴</h3>
                      <span className="text-[12px] text-[var(--ink-secondary)]">
                        基于不可变版本记录 · 按时间倒序
                      </span>
                    </div>
                    {loadingVersions ? (
                      <p className="text-[12.5px] text-[var(--ink-secondary)]">
                        正在加载版本演进记录…
                      </p>
                    ) : sortedVersions.length === 0 ? (
                      <p className="text-[12.5px] text-[var(--ink-secondary)]">
                        暂无版本演进记录。
                      </p>
                    ) : (
                      <ol className="relative border-l border-[var(--border-hairline)] ml-2 space-y-4 pl-5">
                        {sortedVersions.map((rec) => (
                          <li key={rec.id} className="relative">
                            <span className="absolute -left-[27px] top-0.5 w-4 h-4 rounded-full border border-[var(--border-hairline)] bg-white text-[9.5px] font-mono-num flex items-center justify-center text-[var(--ink-secondary)]">
                              {rec.version}
                            </span>
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <span className="font-mono-num text-[12px] font-medium">
                                {formatResearchDateTime(rec.created_at)}
                              </span>
                              <span className="text-[12.5px] font-medium">
                                v{rec.version} · {VERSION_ACTION_LABELS[rec.action] ?? rec.action}
                              </span>
                              <span className="text-[11.5px] text-[var(--ink-secondary)]">
                                {actorDisplay(rec)}
                                {rec.changed_fields.length > 0 &&
                                  ` · ${rec.changed_fields.map(getResearchFieldLabel).join('、')}`}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[12.5px] text-[var(--ink-secondary)] leading-relaxed whitespace-pre-wrap">
                              {humanizeArchiveText(rec.summary)}
                            </p>
                            {rec.evidence_refs.length > 0 && (
                              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px]">
                                {rec.evidence_refs.map((ref, idx) => (
                                  <a
                                    key={`${rec.id}-ref-${idx}`}
                                    href={ref.source_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-[var(--ink-primary)] underline underline-offset-2 break-all hover:opacity-80"
                                  >
                                    {ref.source_name || '来源链接'} ↗
                                  </a>
                                ))}
                              </div>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>
                </>
              )}
            </div>
          </div>

          {/* Right: verbatim evidence rail */}
          {evidenceRailOpen && railEvidences.length > 0 && (
            <aside
              aria-label="证据原文追溯"
              className="max-h-[55dvh] shrink-0 border-t lg:h-full lg:max-h-none lg:w-[280px] lg:border-l lg:border-t-0 border-[var(--border-hairline)] flex flex-col overflow-hidden bg-white"
            >
              <div className="px-3 py-2.5 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
                <span className="font-semibold text-[12.5px]">
                  证据原文追溯（{railEvidences.length}）
                </span>
                <button
                  type="button"
                  onClick={() => setEvidenceRailOpen(false)}
                  className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline underline-offset-2"
                >
                  收起
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                {railEvidences.length === 0 ? (
                  <p className="text-[12px] text-[var(--ink-secondary)]">
                    当前个体暂无可追溯的外部原文引用。
                  </p>
                ) : (
                  railEvidences.map((item) => (
                    <article
                      key={item.key}
                      className="p-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] space-y-1 text-[12px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-medium text-[12px]">{item.sourceName || '来源'}</span>
                        <span className="font-mono-num text-xs text-[var(--ink-secondary)]">
                          {item.date || '日期未注明'}
                        </span>
                      </div>
                      <blockquote className="pl-2.5 border-l-2 border-[var(--border-hairline)] text-[var(--ink-secondary)] leading-relaxed break-words">
                        「{item.quote}」
                      </blockquote>
                      {item.sourceUrl && (
                        <a
                          href={item.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block font-mono-num text-xs text-[var(--ink-secondary)] underline break-all hover:text-[var(--ink-primary)]"
                        >
                          {item.sourceUrl}
                        </a>
                      )}
                    </article>
                  ))
                )}
              </div>
            </aside>
          )}
        </section>
      )}
    </AdminShell>
  );
};
