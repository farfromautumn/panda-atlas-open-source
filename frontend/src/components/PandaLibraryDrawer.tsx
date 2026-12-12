import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError } from '../services/httpWorkbenchRepository';
import { researchApi } from '../services/researchApi';
import { canWriteReviewActions, isViewerRole, useSessionStore } from '../services/sessionStore';
import {
  LibraryPanda,
  LibraryPandaActorType,
  LibraryPandaVersionAction,
  LibraryPandaVersionRecord,
} from '../types/verification';
import {
  formatResearchDateTime,
  getResearchFieldLabel,
  StructuredFieldsTags,
} from './ResearchMetadataBadges';

interface PandaLibraryDrawerProps {
  open: boolean;
  pandas: LibraryPanda[];
  initialPandaId?: string;
  onClose: () => void;
  onPandaUpdated?: (updated: LibraryPanda) => void;
}

const ACTOR_TYPE_META: Record<LibraryPandaActorType, { label: string; className: string }> = {
  system: {
    label: '系统自动',
    className: 'border-[var(--status-update)] text-[var(--status-update)] bg-white',
  },
  human: {
    label: '人工操作',
    className: 'border-[var(--ink-primary)] text-[var(--ink-primary)] bg-[var(--surface-subtle)]',
  },
  rollback: {
    label: '人工回滚',
    className: 'border-[var(--status-verify)] text-[var(--status-verify)] bg-white',
  },
  seed: {
    label: '基准种子',
    className: 'border-[var(--border-hairline)] text-[var(--ink-secondary)] bg-[var(--surface-subtle)]',
  },
};

const ACTION_LABELS: Record<LibraryPandaVersionAction, string> = {
  seed: '初始基线',
  auto_applied: '自动无冲突写入',
  conflict_resolved: '冲突人工裁决写入',
  manual_edit: '人工编辑',
  rollback: '版本回滚',
  baseline_rebuild: '历史底库重建',
};

const DRAWER_FIELD_LABELS: Record<string, string> = {
  base_summary: '档案简介',
  birth_place: '出生地',
  birthplace_legacy_id: '出生地编号',
  die_time: '去世日期',
  death_date: '去世日期',
  birth_date: '出生日期',
  gender_zh: '性别',
  location_zh: '现居地',
  current_location: '现居地',
  offspring_birth_year: '子代出生年份',
  offspring_gender: '子代性别',
};

function humanizeDrawerText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = raw
    .replace(/system\/baseline_rebuild/g, '系统自动整理')
    .replace(/baseline_rebuild/g, '历史底库重建')
    .replace(/panda_community\.sql/g, '历史底库导入')
    .replace(/\bItem\s*\d+\b/gi, '历史批次')
    .replace(/\bfemale\b/gi, '雌性')
    .replace(/\bmale\b/gi, '雄性');
  for (const [key, label] of Object.entries(DRAWER_FIELD_LABELS)) {
    text = text.replaceAll(key, label);
  }
  return text.replace(/[，,]\s*[，,]/g, '，').replace(/\s+/g, ' ').trim();
}

function drawerActor(rec: LibraryPandaVersionRecord): string {
  const meta = ACTOR_TYPE_META[rec.actor_type] ?? ACTOR_TYPE_META.system;
  if (rec.actor_id?.includes('baseline_rebuild')) return '系统自动整理';
  if (!rec.actor_id || rec.actor_id === rec.actor_type) return meta.label;
  return `${meta.label} · ${humanizeDrawerText(rec.actor_id)}`;
}

export const PandaLibraryDrawer: React.FC<PandaLibraryDrawerProps> = ({
  open,
  pandas,
  initialPandaId,
  onClose,
  onPandaUpdated,
}) => {
  const session = useSessionStore();
  const canWrite = canWriteReviewActions(session.auth.user);
  const viewerOnly = isViewerRole(session.auth.user);

  const [selectedPandaId, setSelectedPandaId] = useState<string>('');
  const [versions, setVersions] = useState<LibraryPandaVersionRecord[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [rollbackTargetVersion, setRollbackTargetVersion] = useState<number | null>(null);
  const [rollbackReason, setRollbackReason] = useState('');
  const [submittingRollback, setSubmittingRollback] = useState(false);

  const wasOpenRef = React.useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      if (initialPandaId && pandas.some((p) => p.id === initialPandaId)) {
        setSelectedPandaId(initialPandaId);
      } else if (!selectedPandaId || !pandas.some((p) => p.id === selectedPandaId)) {
        setSelectedPandaId(pandas[0]?.id ?? '');
      }
      setNoticeMsg(null);
      setErrorMsg(null);
      setConflictError(false);
      setRollbackTargetVersion(null);
      setRollbackReason('');
    } else if (!pandas.some((p) => p.id === selectedPandaId)) {
      setSelectedPandaId(pandas[0]?.id ?? '');
    }
  }, [open, initialPandaId, pandas, selectedPandaId]);

  const currentPanda = useMemo(
    () => pandas.find((p) => p.id === selectedPandaId) ?? pandas[0] ?? null,
    [pandas, selectedPandaId],
  );

  const loadVersions = useCallback(async (pandaId: string) => {
    if (!pandaId) {
      setVersions([]);
      return;
    }
    setLoadingVersions(true);
    setErrorMsg(null);
    setConflictError(false);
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
    if (open && currentPanda?.id) {
      void loadVersions(currentPanda.id);
    }
  }, [open, currentPanda?.id, loadVersions]);

  const handleRefreshLatest = async () => {
    if (!currentPanda) return;
    setErrorMsg(null);
    setConflictError(false);
    setNoticeMsg(null);
    try {
      const latestPandas = await researchApi.listLibraryPandas();
      const matched = latestPandas.find((p) => p.id === currentPanda.id);
      if (matched) {
        onPandaUpdated?.(matched);
      }
      await loadVersions(currentPanda.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '刷新最新资料库状态失败。');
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
    setConflictError(false);
    setNoticeMsg(null);
    try {
      const res = await researchApi.rollbackLibraryPanda(currentPanda.id, {
        target_version: targetVersion,
        expected_current_version: currentPanda.version,
        reason: rollbackReason.trim(),
      });
      onPandaUpdated?.(res.panda);
      setRollbackTargetVersion(null);
      setRollbackReason('');
      setNoticeMsg(
        `已成功回滚至 v${targetVersion}，当前最新版本号为 v${res.panda.version}（已生成不可变回滚留痕）。`,
      );
      await loadVersions(currentPanda.id);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 409 || err.code === 'version_conflict')) {
        setConflictError(true);
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : '执行版本回滚失败。');
      }
    } finally {
      setSubmittingRollback(false);
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="资料库条目详情与版本历史"
      className="fixed inset-0 z-50 bg-black/35 flex justify-end"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[680px] h-full bg-white border-l border-[var(--border-hairline)] flex flex-col overflow-hidden text-[13px]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="px-5 py-3.5 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3 shrink-0 bg-white">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold text-[var(--ink-primary)] truncate">
              隔离资料库条目详情与版本历史
            </h2>
            <p className="text-[12px] text-[var(--ink-secondary)]">
              展示结构化合并字段、完整摘要、来源出处及不可变版本回滚留痕
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 rounded-[4px] border border-[var(--border-hairline)] text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            关闭
          </button>
        </header>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {pandas.length === 0 ? (
            <p className="text-[var(--ink-secondary)]">暂无隔离资料库熊猫条目。</p>
          ) : (
            <>
              {/* Selector & Refresh */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <label
                    htmlFor="drawer-panda-select"
                    className="text-[12.5px] font-medium text-[var(--ink-secondary)] shrink-0"
                  >
                    选择资料库条目
                  </label>
                  <select
                    id="drawer-panda-select"
                    value={currentPanda?.id ?? ''}
                    onChange={(e) => {
                      setSelectedPandaId(e.target.value);
                      setRollbackTargetVersion(null);
                      setRollbackReason('');
                      setNoticeMsg(null);
                    }}
                    className="h-9 px-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[13px] min-w-[200px] flex-1"
                  >
                    {pandas.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.studbook_id ? ` · 谱系号 ${p.studbook_id}` : ''} · v{p.version}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRefreshLatest()}
                  className="h-9 px-3 rounded-[4px] border border-[var(--border-hairline)] text-[12.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                >
                  刷新最新版本
                </button>
              </div>

              {viewerOnly && (
                <div
                  role="status"
                  className="px-3.5 py-2 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[12.5px] text-[var(--ink-secondary)]"
                >
                  只读账号仅支持查看资料库详情与版本历史，回滚等写操作已禁用。
                </div>
              )}

              {errorMsg && (
                <div
                  role="alert"
                  className="px-3.5 py-2.5 border border-[var(--status-conflict)] rounded-[4px] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-2 text-[var(--status-conflict)]"
                >
                  <span>{errorMsg}</span>
                  {conflictError && (
                    <button
                      type="button"
                      onClick={() => void handleRefreshLatest()}
                      className="px-2.5 py-1 rounded-[4px] border border-[var(--status-conflict)] bg-white text-[12px] font-medium hover:bg-[var(--surface-hover)]"
                    >
                      立即刷新版本
                    </button>
                  )}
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

              {/* Current Panda Snapshot Card */}
              {currentPanda && (
                <section
                  aria-label="当前资料库条目快照"
                  className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-[var(--surface-subtle)] space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[16px] font-semibold text-[var(--ink-primary)]">
                        {currentPanda.name}
                      </h3>
                      <span className="px-2 py-0.5 rounded-[3px] border border-[var(--ink-primary)] bg-white font-mono-num text-[11.5px] font-semibold">
                        v{currentPanda.version}
                      </span>
                      {currentPanda.is_auto_updated_recently && (
                        <span className="px-2 py-0.5 rounded-[3px] border border-[var(--status-update)] text-[11px] font-medium text-[var(--status-update)] bg-white">
                          近期自动更新
                        </span>
                      )}
                    </div>
                    <span className="font-mono-num text-[11.5px] text-[var(--ink-secondary)]">
                      更新于 {formatResearchDateTime(currentPanda.updated_at)}
                    </span>
                  </div>

                  <StructuredFieldsTags
                    fields={{
                      studbook_id: currentPanda.studbook_id,
                      gender: currentPanda.gender,
                      current_location: currentPanda.current_location,
                      birth_date: currentPanda.birth_date,
                      aliases: currentPanda.aliases,
                    }}
                  />

                  <div className="p-3 border border-[var(--border-hairline)] rounded-[4px] bg-white space-y-1">
                    <div className="text-[11.5px] font-medium text-[var(--ink-secondary)]">
                      当前结构化合并完整摘要
                    </div>
                    <p className="text-[13px] text-[var(--ink-primary)] leading-relaxed whitespace-pre-wrap">
                      {currentPanda.summary || '暂无摘要'}
                    </p>
                  </div>

                  {(currentPanda.source_snapshot || currentPanda.last_source_url) && (
                    <div className="text-[11.5px] font-mono-num text-[var(--ink-secondary)] space-y-0.5">
                      {currentPanda.source_snapshot && (
                        <div>底库快照来源：{currentPanda.source_snapshot}</div>
                      )}
                      {currentPanda.last_source_url && (
                        <div className="truncate">
                          最近来源：
                          <a
                            href={currentPanda.last_source_url}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-[var(--ink-primary)]"
                          >
                            {currentPanda.last_source_url}
                          </a>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* Version History Timeline */}
              <section aria-label="不可变版本历史" className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    版本变更历史 ({versions.length})
                  </h3>
                  <span className="text-[12px] text-[var(--ink-secondary)]">
                    按版本号倒序 · 支持回滚至任意历史版本
                  </span>
                </div>

                {currentPanda?.legacy_panda_id != null && (
                  <details className="border border-[var(--border-hairline)] rounded-[5px] bg-white">
                    <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] rounded-[5px]">
                      档案元信息
                    </summary>
                    <div className="border-t border-[var(--border-hairline)] px-3 py-2 text-[11.5px] text-[var(--ink-secondary)]">
                      <span className="font-mono-num">原库编号 {currentPanda.legacy_panda_id}</span>
                    </div>
                  </details>
                )}

                {loadingVersions ? (
                  <p role="status" className="text-[var(--ink-secondary)] py-3">
                    正在加载版本历史…
                  </p>
                ) : versions.length === 0 ? (
                  <p className="text-[var(--ink-secondary)] py-3">暂无版本变更记录。</p>
                ) : (
                  <div className="space-y-3">
                    {versions.map((rec) => {
                      const isCurrent = currentPanda?.version === rec.version;
                      const actorMeta = ACTOR_TYPE_META[rec.actor_type] ?? ACTOR_TYPE_META.system;
                      const isRollingBackThis = rollbackTargetVersion === rec.version;

                      return (
                        <article
                          key={rec.id}
                          data-version-item={rec.version}
                          className={`p-4 border rounded-[5px] space-y-2.5 ${
                            isCurrent
                              ? 'border-[var(--ink-primary)] bg-white'
                              : 'border-[var(--border-hairline)] bg-white'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono-num text-[13.5px] font-semibold text-[var(--ink-primary)]">
                                v{rec.version}
                              </span>
                              {isCurrent && (
                                <span className="px-1.5 py-0.5 rounded-[3px] bg-[var(--ink-primary)] text-white text-[11px]">
                                  当前版本
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded-[3px] border text-[11px] font-medium ${actorMeta.className}`}
                              >
                                {actorMeta.label}
                              </span>
                              <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                                {ACTION_LABELS[rec.action] ?? rec.action}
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

                          <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                            <span>操作者：{drawerActor(rec)}</span>
                            {rec.base_version != null && (
                              <span className="font-mono-num">· 基于 v{rec.base_version}</span>
                            )}
                            {rec.trigger_run_id && <span>· 由 AI 采集任务触发</span>}
                          </div>

                          {rec.changed_fields.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                              <span className="text-[var(--ink-secondary)]">变更字段：</span>
                              {rec.changed_fields.map((field) => (
                                <span
                                  key={field}
                                  className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--ink-primary)]"
                                >
                                  {getResearchFieldLabel(field)}
                                </span>
                              ))}
                            </div>
                          )}

                          <p className="text-[12.5px] text-[var(--ink-primary)] leading-relaxed whitespace-pre-wrap">
                            {humanizeDrawerText(rec.summary)}
                          </p>

                          <StructuredFieldsTags
                            fields={rec.structured_snapshot}
                            excludeKeys={['summary']}
                          />

                          {rec.reason && (
                            <div className="text-[12px] text-[var(--ink-secondary)]">
                              变更/回滚说明：{humanizeDrawerText(rec.reason)}
                            </div>
                          )}

                          {rec.evidence_refs.length > 0 && (
                            <div className="pt-2 border-t border-[var(--border-hairline)] space-y-1.5">
                              <div className="text-[11.5px] font-medium text-[var(--ink-secondary)]">
                                证据出处 ({rec.evidence_refs.length})
                              </div>
                              {rec.evidence_refs.map((ev, idx) => (
                                <div
                                  key={`${rec.id}-ev-${idx}`}
                                  className="p-2.5 rounded-[4px] bg-[var(--surface-subtle)] border border-[var(--border-hairline)] space-y-1 text-[12px]"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono-num text-[11.5px]">
                                    <span className="font-medium text-[var(--ink-primary)]">
                                      {ev.source_name}
                                    </span>
                                    <span className="text-[var(--ink-secondary)]">
                                      来源发布时间：{ev.published_at ?? ev.published_on ?? '暂无'}
                                    </span>
                                  </div>
                                  {ev.verbatim_quote && (
                                    <blockquote className="pl-2.5 border-l-2 border-[var(--border-hairline)] text-[var(--ink-secondary)]">
                                      「{ev.verbatim_quote}」
                                    </blockquote>
                                  )}
                                  {ev.source_url && (
                                    <a
                                      href={ev.source_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="block font-mono-num text-[11px] text-[var(--ink-secondary)] underline break-all hover:text-[var(--ink-primary)]"
                                    >
                                      {ev.source_url}
                                    </a>
                                  )}
                                </div>
                              ))}
                            </div>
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
                                      className="h-8 px-3.5 rounded-[4px] bg-[var(--ink-primary)] text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50"
                                    >
                                      {submittingRollback ? '正在回滚…' : `确认回滚至 v${rec.version}`}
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
                                    setConflictError(false);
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
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
