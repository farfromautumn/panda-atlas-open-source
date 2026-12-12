import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';

import { EvidenceKindTag, EvidenceTierBadge } from '../components/StatusPill';
import { AdminShell, formatDateTime } from '../components/admin/AdminShell';
import {
  createLocalExperienceRule,
  deleteLocalExperienceRule,
  readLocalExperienceRules,
  subscribeLocalExperienceRules,
  updateLocalExperienceRule,
  createBackendExperience,
  deleteBackendExperience,
  isExperienceBackendFallback,
  listBackendExperiences,
  subscribeExperienceUpdates,
  updateBackendExperience,
  type BackendExperienceRule,
  type ExperienceScope,
  type LocalExperienceRule,
} from '../lib/opsExperienceBridge';
import { workbenchRepository } from '../services';
import { canWriteReviewActions, isViewerRole, sessionStore, useSessionStore } from '../services/sessionStore';
import type {
  ExperienceRecord,
  MockEvidence,
  NavigateOptions,
  WorkbenchRoute,
} from '../types/verification';
import type { SourceReliability } from '../types/v6';

type Status = ExperienceRecord['status'];
type StatusFilter = Status | 'all';
type ScopeFilter = ExperienceScope | 'all';

const statusLabel: Record<Status, string> = {
  pending: '待确认',
  confirmed: '已确认',
  revoked: '已撤销',
};

const SCOPE_OPTIONS: ExperienceScope[] = [
  '身份核验 · 审核 Agent',
  '检索策略 · 检索 Agent',
  '事实核验 · 审核 Agent',
  '来源可信度 · 全局策略',
];

const SCOPE_FILTERS: Array<{ key: ScopeFilter; label: string }> = [
  { key: 'all', label: '全部范围' },
  { key: '身份核验 · 审核 Agent', label: '身份核验' },
  { key: '检索策略 · 检索 Agent', label: '检索策略' },
  { key: '事实核验 · 审核 Agent', label: '事实核验' },
  { key: '来源可信度 · 全局策略', label: '来源可信度' },
];

const BACKEND_SCOPE: Record<string, ExperienceScope> = {
  same_name: '身份核验 · 审核 Agent',
  alias: '身份核验 · 审核 Agent',
  date_semantics: '事实核验 · 审核 Agent',
  historic_migration: '事实核验 · 审核 Agent',
  republication: '事实核验 · 审核 Agent',
  insufficient_evidence: '来源可信度 · 全局策略',
};

const control =
  'px-2.5 py-1.5 border border-border rounded-lg bg-card hover:bg-accent disabled:opacity-45';

interface RuleView {
  key: string;
  origin: 'local' | 'persisted' | 'backend';
  title: string;
  rule: string;
  correction?: string;
  scope: ExperienceScope;
  status: Status;
  sourceLabel: string;
  createdAt: string;
  updatedAt: string;
  version?: number;
  keywords?: string[];
  recallCount?: number;
  local?: LocalExperienceRule;
  persisted?: BackendExperienceRule;
  backend?: ExperienceRecord;
}

function timeValue(value: string): number {
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function StatusPill({ status }: { status: Status }) {
  const tone =
    status === 'confirmed'
      ? 'bg-secondary text-primary'
      : status === 'pending'
        ? 'bg-[var(--pw-amber-soft)] text-[var(--pw-amber)]'
        : 'bg-muted text-muted-foreground';
  return <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${tone}`}>{statusLabel[status]}</span>;
}

function ScopeTag({ scope }: { scope: ExperienceScope }) {
  return (
    <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[10.5px]">{scope}</span>
  );
}

function LearningLoopBanner() {
  const steps = [
    { mark: '①', title: '审核员正常裁决冲突', sub: '人工判断留下理由与证据' },
    { mark: '②', title: 'AI 自动提炼经验并人工确认', sub: '候选经验确认后才生效' },
    { mark: '③', title: '检索与审核按需召回生效', sub: '后续任务按适用范围召回' },
  ];
  return (
    <section aria-label="经验学习闭环" className="rounded-2xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        {steps.map((step, index) => (
          <div key={step.mark} className="flex min-w-0 flex-1 items-center gap-2">
            <span className="bg-secondary text-primary flex size-7 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold">
              {step.mark}
            </span>
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium">{step.title}</span>
              <span className="text-muted-foreground block text-[11px]">{step.sub}</span>
            </span>
            {index < steps.length - 1 && (
              <ArrowRight className="text-muted-foreground ml-auto hidden size-4 shrink-0 sm:block" />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

export function ExperienceSettingsPanel() {
  const { auth, dataMode, datasetScope } = useSessionStore();
  const api = workbenchRepository.v6;
  const readOnly = !canWriteReviewActions(auth.user, dataMode, datasetScope);
  const viewerOnly = isViewerRole(auth.user);
  const reviewerName = auth.user?.display_name ?? '评审员';

  const [rules, setRules] = useState<ExperienceRecord[]>([]);
  const [persistedRules, setPersistedRules] = useState<BackendExperienceRule[]>([]);
  const [localRules, setLocalRules] = useState<LocalExperienceRule[]>(() => readLocalExperienceRules());
  const [reliability, setReliability] = useState<SourceReliability[]>([]);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [selectedId, setSelectedId] = useState('');
  const [versions, setVersions] = useState<ExperienceRecord[]>([]);
  const [evidence, setEvidence] = useState<MockEvidence[]>([]);
  const [rationale, setRationale] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const [persisting, setPersisting] = useState(false);
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');

  const [creating, setCreating] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createRule, setCreateRule] = useState('');
  const [createScope, setCreateScope] = useState<ExperienceScope>(SCOPE_OPTIONS[0]);
  const [editingId, setEditingId] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editRule, setEditRule] = useState('');
  const [editScope, setEditScope] = useState<ExperienceScope>(SCOPE_OPTIONS[0]);

  useEffect(() => subscribeLocalExperienceRules(setLocalRules), []);

  useEffect(() => {
    if (!api || !auth.user) {
      setRules([]);
      setPersistedRules([]);
      setReliability([]);
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    setError('');
    Promise.allSettled([
      listBackendExperiences(),
      workbenchRepository.listExperiences(),
      api.getSourceReliability(datasetScope),
    ])
      .then(([persistedResult, rulesResult, reliabilityResult]) => {
        if (!current) return;
        if (persistedResult.status === 'fulfilled') {
          setPersistedRules(persistedResult.value);
        } else {
          setPersistedRules([]);
          setError(
            persistedResult.reason instanceof Error
              ? persistedResult.reason.message
              : '读取后端经验策略库失败，请稍后重试。',
          );
        }
        if (rulesResult.status === 'fulfilled') {
          setRules(rulesResult.value);
        } else {
          setRules([]);
        }
        setReliability(reliabilityResult.status === 'fulfilled' ? reliabilityResult.value : []);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [api, auth.user, datasetScope]);

  useEffect(() => {
    if (!auth.user) return undefined;
    return subscribeExperienceUpdates(() => {
      listBackendExperiences()
        .then((items) => setPersistedRules(items))
        .catch(() => {
          // Keep the last known rules when the backend is briefly unreachable.
        });
    });
  }, [auth.user]);

  useEffect(() => {
    if (!api || !selectedId) return;
    let current = true;
    setLoadingDetails(true);
    setDetailError('');
    Promise.all([
      api.getExperienceHistory(selectedId, datasetScope),
      api.getExperienceEvidence(selectedId, datasetScope),
    ])
      .then(
        ([history, citations]) => {
          if (!current) return;
          setVersions(history);
          setEvidence(citations);
        },
        (err: Error) => {
          if (current) setDetailError(err.message);
        },
      )
      .finally(() => {
        if (current) setLoadingDetails(false);
      });
    return () => {
      current = false;
    };
  }, [api, datasetScope, selectedId, rules.find((item) => item.id === selectedId)?.version]);

  const merged = useMemo<RuleView[]>(() => {
    const persistedConflicts = new Set(
      persistedRules.map((item) => item.conflictId).filter((id): id is string => Boolean(id)),
    );
    const localViews: RuleView[] = localRules
      .filter((item) => !item.conflictId || !persistedConflicts.has(item.conflictId))
      .map((item) => ({
        key: `local:${item.id}`,
        origin: 'local',
        title: item.title,
        rule: item.rule,
        scope: item.scope,
        status: item.status,
        sourceLabel: item.sourceLabel,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        local: item,
      }));
    const persistedViews: RuleView[] = persistedRules.map((item) => ({
      key: `persisted:${item.id}`,
      origin: 'persisted',
      title: item.title,
      rule: item.rule,
      scope: item.scope,
      status: item.status,
      sourceLabel: item.sourceLabel,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      version: item.version,
      keywords: item.keywords,
      recallCount: item.recallCount,
      persisted: item,
    }));
    const backendViews: RuleView[] = rules.map((item) => ({
      key: `backend:${item.id}`,
      origin: 'backend',
      title: item.scenario,
      rule: item.rule,
      correction: item.correction,
      scope: BACKEND_SCOPE[item.errorType] ?? '事实核验 · 审核 Agent',
      status: item.status,
      sourceLabel: '后端策略库（旧版经验）',
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
      version: item.version,
      keywords: item.keywords,
      backend: item,
    }));
    return [...localViews, ...persistedViews, ...backendViews].sort(
      (a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt),
    );
  }, [localRules, persistedRules, rules]);

  const filtered = merged.filter(
    (item) =>
      (filter === 'all' || item.status === filter) &&
      (scopeFilter === 'all' || item.scope === scopeFilter),
  );

  async function decide(record: ExperienceRecord, outcome: 'confirmed' | 'revoked') {
    if (readOnly || saving || !rationale.trim()) return;
    setSaving(true);
    setError('');
    try {
      const updated = await workbenchRepository.decideExperience(record.id, {
        outcome,
        expectedVersion: record.version,
        reviewer: reviewerName,
        rationale: rationale.trim(),
      });
      setRules((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      setRationale('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新经验规则失败。');
    } finally {
      setSaving(false);
    }
  }

  function startCreate() {
    setCreating(true);
    setCreateTitle('');
    setCreateRule('');
    setCreateScope(SCOPE_OPTIONS[0]);
  }

  async function saveCreate() {
    if (!createTitle.trim() || !createRule.trim() || persisting) return;
    setPersisting(true);
    setError('');
    try {
      const created = await createBackendExperience({
        title: createTitle,
        rule: createRule,
        scope: createScope,
        sourceLabel: '工作台人工确认',
        status: 'confirmed',
        reviewer: reviewerName,
      });
      setPersistedRules((previous) => [created, ...previous]);
      setCreating(false);
      setFilter('all');
      setScopeFilter('all');
    } catch (err) {
      if (!isExperienceBackendFallback(err)) {
        setError(err instanceof Error ? err.message : '保存经验规则失败，请稍后重试。');
        return;
      }
      const created = createLocalExperienceRule({
        title: createTitle,
        rule: createRule,
        scope: createScope,
        sourceLabel: '工作台人工确认',
        status: 'confirmed',
        reviewer: reviewerName,
      });
      if (!created) {
        setError('保存经验规则失败，请检查标题、规则内容与浏览器存储权限。');
        return;
      }
      setCreating(false);
      setFilter('all');
      setScopeFilter('all');
    } finally {
      setPersisting(false);
    }
  }

  function startEditFields(id: string, title: string, rule: string, scope: ExperienceScope) {
    setEditingId(id);
    setEditTitle(title);
    setEditRule(rule);
    setEditScope(scope);
  }

  function startEdit(item: LocalExperienceRule) {
    startEditFields(item.id, item.title, item.rule, item.scope);
  }

  async function saveEdit(id: string) {
    const persisted = persistedRules.find((item) => item.id === id);
    if (persisted) {
      setPersisting(true);
      setError('');
      try {
        const updated = await updateBackendExperience(id, {
          expectedVersion: persisted.version,
          title: editTitle,
          rule: editRule,
          scope: editScope,
        });
        setPersistedRules((previous) => previous.map((item) => (item.id === id ? updated : item)));
        setEditingId('');
      } catch (err) {
        setError(err instanceof Error ? err.message : '更新经验规则失败，请稍后重试。');
      } finally {
        setPersisting(false);
      }
      return;
    }
    const updated = updateLocalExperienceRule(id, {
      title: editTitle,
      rule: editRule,
      scope: editScope,
    });
    if (!updated) {
      setError('更新经验规则失败，请稍后重试。');
      return;
    }
    setEditingId('');
    setError('');
  }

  function toggleLocal(item: LocalExperienceRule, status: Status) {
    const updated = updateLocalExperienceRule(item.id, { status });
    if (!updated) setError('更新经验规则状态失败，请稍后重试。');
  }

  async function togglePersisted(item: BackendExperienceRule, status: Status) {
    setPersisting(true);
    setError('');
    try {
      const updated = await updateBackendExperience(item.id, {
        expectedVersion: item.version,
        status,
      });
      setPersistedRules((previous) => previous.map((rule) => (rule.id === item.id ? updated : rule)));
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新经验规则状态失败，请稍后重试。');
    } finally {
      setPersisting(false);
    }
  }

  function removeLocal(id: string) {
    if (!deleteLocalExperienceRule(id)) {
      setError('删除经验规则失败，请稍后重试。');
      return;
    }
    if (selectedId === id) setSelectedId('');
    setEditingId((previous) => (previous === id ? '' : previous));
  }

  async function removePersisted(item: BackendExperienceRule) {
    setPersisting(true);
    setError('');
    try {
      await deleteBackendExperience(item.id);
      setPersistedRules((previous) => previous.filter((rule) => rule.id !== item.id));
      setEditingId((previous) => (previous === item.id ? '' : previous));
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除经验规则失败，请稍后重试。');
    } finally {
      setPersisting(false);
    }
  }

  const renderEditForm = (itemId: string) => (
    <div className="mt-2 space-y-2">
      <label className="block">
        <span className="mb-1 block text-[12px]">经验标题</span>
        <input
          className={`w-full ${control}`}
          maxLength={120}
          value={editTitle}
          onChange={(event) => setEditTitle(event.target.value)}
        />
      </label>
      <label className="block">
        <span className="mb-1 block text-[12px]">规则内容</span>
        <textarea
          className={`w-full ${control}`}
          rows={3}
          maxLength={2000}
          value={editRule}
          onChange={(event) => setEditRule(event.target.value)}
        />
      </label>
      <label className="block">
        <span className="mb-1 block text-[12px]">适用范围</span>
        <select
          className={control}
          value={editScope}
          onChange={(event) => setEditScope(event.target.value as ExperienceScope)}
        >
          {SCOPE_OPTIONS.map((scope) => (
            <option value={scope} key={scope}>
              {scope}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className="bg-primary text-primary-foreground rounded-lg px-3 py-1.5 font-medium hover:opacity-90 disabled:opacity-45"
          disabled={!editTitle.trim() || !editRule.trim() || persisting}
          onClick={() => void saveEdit(itemId)}
        >
          保存修改
        </button>
        <button type="button" className={control} onClick={() => setEditingId('')}>
          取消
        </button>
      </div>
    </div>
  );

  return (
    <div className="space-y-5 text-[13px]">
      <div>
        <h2 className="text-[15px] font-semibold text-foreground">审核经验规则与来源可信度</h2>
        <p className="text-muted-foreground mt-1 text-[12.5px] leading-relaxed">
          人工确认的审核经验与来源评分。确认后的经验会写入后端策略库，供检索与审核 Agent 按需召回；后端不可达时暂存本地经验库。
        </p>
      </div>

      <LearningLoopBanner />

      {!auth.user ? (
        <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
          <span className="text-muted-foreground">
            登录后可读取后端策略库与来源可信度评分；浏览器中已保存的本地经验仍可查看。
          </span>
          <button
            type="button"
            onClick={() => sessionStore.openLoginModal()}
            className="bg-primary text-primary-foreground shrink-0 rounded-lg px-3.5 py-1.5 font-medium hover:opacity-90"
          >
            登录工作台
          </button>
        </div>
      ) : readOnly ? (
        <p className="bg-muted/50 text-muted-foreground rounded-lg border border-border px-3.5 py-2">
          {viewerOnly
            ? '只读账号仅支持查看经验规则与来源 Beta 可信度评分；新增、编辑、确认或撤销需要审核员或管理员账号。'
            : '当前身份为只读状态，新增、编辑、确认或撤销需要审核员或管理员账号。'}
        </p>
      ) : null}

      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {!api && auth.user && (
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          <p className="text-muted-foreground">演示环境暂未启用后端策略库，仍可查看本地经验规则。</p>
        </div>
      )}

      <section
        aria-labelledby="experience-heading"
        className="space-y-3 rounded-2xl border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="experience-heading" className="font-semibold text-[14px]">
            审核经验规则
            <span className="text-muted-foreground ml-2 text-[11.5px] font-normal">
              当前筛选 {filtered.length} 条 · 共 {merged.length} 条
            </span>
          </h3>
          {!readOnly && (
            <button
              type="button"
              onClick={startCreate}
              className="bg-primary text-primary-foreground inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[12px] font-medium hover:opacity-90"
            >
              <Plus className="size-3.5" /> 新增经验规则
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div role="group" aria-label="按状态筛选" className="flex flex-wrap items-center gap-1.5">
            {(['all', 'confirmed', 'pending', 'revoked'] as StatusFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={`rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                  filter === key
                    ? 'border-primary bg-secondary text-primary font-medium'
                    : 'border-border bg-card text-muted-foreground hover:bg-accent'
                }`}
              >
                {key === 'all' ? '全部' : statusLabel[key]}
              </button>
            ))}
          </div>
          <div role="group" aria-label="按范围筛选" className="flex flex-wrap items-center gap-1.5">
            {SCOPE_FILTERS.map((item) => (
              <button
                key={item.key}
                type="button"
                aria-pressed={scopeFilter === item.key}
                onClick={() => setScopeFilter(item.key)}
                className={`rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                  scopeFilter === item.key
                    ? 'border-primary bg-secondary text-primary font-medium'
                    : 'border-border bg-card text-muted-foreground hover:bg-accent'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {creating && (
          <form
            className="bg-muted/30 space-y-2 rounded-xl border border-border p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void saveCreate();
            }}
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-[12px]">经验标题</span>
                <input
                  className={`w-full ${control}`}
                  maxLength={120}
                  required
                  value={createTitle}
                  onChange={(event) => setCreateTitle(event.target.value)}
                  placeholder="例如：同名个体优先核对谱系号"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[12px]">适用范围</span>
                <select
                  className={control}
                  value={createScope}
                  onChange={(event) => setCreateScope(event.target.value as ExperienceScope)}
                >
                  {SCOPE_OPTIONS.map((scope) => (
                    <option value={scope} key={scope}>
                      {scope}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block">
              <span className="mb-1 block text-[12px]">规则内容</span>
              <textarea
                className={`w-full ${control}`}
                rows={3}
                maxLength={2000}
                required
                value={createRule}
                onChange={(event) => setCreateRule(event.target.value)}
                placeholder="写下可复用的判断规则，例如：遇到同名个体时，先比对谱系号与出生日期，再判断是否为同一只。"
              />
            </label>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="submit"
                className="bg-primary text-primary-foreground rounded-lg px-3 py-1.5 font-medium hover:opacity-90 disabled:opacity-45"
                disabled={!createTitle.trim() || !createRule.trim() || persisting}
              >
                {persisting ? '保存中…' : '保存经验'}
              </button>
              <button type="button" className={control} onClick={() => setCreating(false)}>
                取消
              </button>
            </div>
          </form>
        )}

        {loading && !merged.length && (
          <p role="status" className="text-muted-foreground">
            正在加载后端策略库…
          </p>
        )}

        {filtered.length > 0 ? (
          <div className="space-y-3">
            {filtered.map((view) => {
              if (view.origin === 'local' && view.local) {
                const item = view.local;
                const editing = editingId === item.id;
                return (
                  <article key={view.key} className="rounded-2xl border border-border bg-card p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <StatusPill status={view.status} />
                        <ScopeTag scope={view.scope} />
                        <span className="bg-secondary text-primary rounded-full px-2 py-0.5 text-[10.5px]">
                          工作台已确认 · 待接入后端策略引擎
                        </span>
                      </div>
                      <span className="text-muted-foreground text-[11px]">
                        更新于 {formatDateTime(view.updatedAt)}
                      </span>
                    </div>
                    {editing ? (
                      renderEditForm(item.id)
                    ) : (
                      <>
                        <h4 className="mt-2 break-words text-[14px] font-semibold">{view.title}</h4>
                        <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{view.rule}</p>
                      </>
                    )}
                    <p className="text-muted-foreground mt-2 text-[11px]">
                      经验来源：{view.sourceLabel}
                      {item.reviewer ? ` · ${item.reviewer}` : ''}
                      {item.pandaName ? ` · ${item.pandaName}` : ''}
                    </p>
                    {!readOnly && !editing && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent"
                          onClick={() => startEdit(item)}
                        >
                          <Pencil className="size-3" /> 编辑
                        </button>
                        {item.status !== 'confirmed' ? (
                          <button
                            type="button"
                            className="bg-secondary text-primary rounded-lg px-2.5 py-1 text-[11.5px] font-medium hover:opacity-90"
                            onClick={() => toggleLocal(item, 'confirmed')}
                          >
                            确认生效
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="text-muted-foreground rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent"
                            onClick={() => toggleLocal(item, 'revoked')}
                          >
                            撤销停用
                          </button>
                        )}
                        <button
                          type="button"
                          className="text-destructive inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent"
                          onClick={() => removeLocal(item.id)}
                        >
                          <Trash2 className="size-3" /> 删除
                        </button>
                      </div>
                    )}
                  </article>
                );
              }

              if (view.origin === 'persisted' && view.persisted) {
                const rule = view.persisted;
                const editing = editingId === rule.id;
                return (
                  <article key={view.key} className="rounded-2xl border border-border bg-card p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <StatusPill status={view.status} />
                        <ScopeTag scope={view.scope} />
                        <span className="bg-secondary text-primary rounded-full px-2 py-0.5 text-[10.5px]">
                          已入后端策略库
                        </span>
                        <span className="text-muted-foreground text-[10.5px]">v{view.version}</span>
                        {rule.recallCount > 0 && (
                          <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[10.5px]">
                            已召回 {rule.recallCount} 次
                          </span>
                        )}
                      </div>
                      <span className="text-muted-foreground text-[11px]">
                        更新于 {formatDateTime(view.updatedAt)}
                      </span>
                    </div>
                    {editing ? (
                      renderEditForm(rule.id)
                    ) : (
                      <>
                        <h4 className="mt-2 break-words text-[14px] font-semibold">{view.title}</h4>
                        <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{view.rule}</p>
                      </>
                    )}
                    {!editing && view.keywords?.length ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {view.keywords.map((keyword) => (
                          <span
                            key={keyword}
                            className="bg-muted/70 text-muted-foreground rounded-full px-2 py-0.5 text-[10.5px]"
                          >
                            {keyword}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <p className="text-muted-foreground mt-2 text-[11px]">
                      经验来源：{view.sourceLabel}
                      {rule.reviewer ? ` · ${rule.reviewer}` : ''}
                      {rule.pandaName ? ` · ${rule.pandaName}` : ''}
                    </p>
                    {!readOnly && !editing && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent disabled:opacity-45"
                          disabled={persisting}
                          onClick={() => startEditFields(rule.id, rule.title, rule.rule, rule.scope)}
                        >
                          <Pencil className="size-3" /> 编辑
                        </button>
                        {rule.status !== 'confirmed' ? (
                          <button
                            type="button"
                            className="bg-secondary text-primary rounded-lg px-2.5 py-1 text-[11.5px] font-medium hover:opacity-90 disabled:opacity-45"
                            disabled={persisting}
                            onClick={() => void togglePersisted(rule, 'confirmed')}
                          >
                            确认生效
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="text-muted-foreground rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent disabled:opacity-45"
                            disabled={persisting}
                            onClick={() => void togglePersisted(rule, 'revoked')}
                          >
                            撤销停用
                          </button>
                        )}
                        <button
                          type="button"
                          className="text-destructive inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-[11.5px] hover:bg-accent disabled:opacity-45"
                          disabled={persisting}
                          onClick={() => void removePersisted(rule)}
                        >
                          <Trash2 className="size-3" /> 删除
                        </button>
                      </div>
                    )}
                  </article>
                );
              }

              const record = view.backend;
              if (!record) return null;
              const expanded = selectedId === record.id;
              return (
                <article key={view.key} className="rounded-2xl border border-border bg-card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <StatusPill status={view.status} />
                      <ScopeTag scope={view.scope} />
                      <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[10.5px]">
                        后端策略库
                      </span>
                      <span className="text-muted-foreground text-[10.5px]">v{view.version}</span>
                    </div>
                    <span className="text-muted-foreground text-[11px]">
                      创建于 {formatDateTime(view.createdAt)}
                    </span>
                  </div>
                  <h4 className="mt-2 break-words text-[14px] font-semibold">{view.title}</h4>
                  <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{view.rule}</p>
                  {view.correction && (
                    <p className="text-muted-foreground mt-1 text-[12px] leading-relaxed">
                      人工纠正：{view.correction}
                    </p>
                  )}
                  {view.keywords?.length ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {view.keywords.map((keyword) => (
                        <span
                          key={keyword}
                          className="bg-muted/70 text-muted-foreground rounded-full px-2 py-0.5 text-[10.5px]"
                        >
                          {keyword}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-foreground text-[11px]">经验来源：{view.sourceLabel}</span>
                    <button
                      type="button"
                      className="text-primary text-[11.5px] font-medium hover:underline"
                      aria-expanded={expanded}
                      onClick={() => {
                        setSelectedId(expanded ? '' : record.id);
                        setVersions([]);
                        setEvidence([]);
                        setRationale('');
                      }}
                    >
                      {expanded ? '收起证据与版本' : '查看证据与版本'}
                    </button>
                  </div>

                  {expanded && (
                    <div className="bg-muted/30 mt-3 space-y-3 rounded-xl border border-border p-3">
                      {loadingDetails ? (
                        <p role="status">正在加载关联证据与历史版本…</p>
                      ) : detailError ? (
                        <p role="alert" className="text-destructive">
                          {detailError}
                        </p>
                      ) : (
                        <>
                          <h5 className="font-medium">关联证据</h5>
                          {evidence.length ? (
                            evidence.map((item) => (
                              <div key={item.id} className="space-y-1">
                                <a
                                  className="underline"
                                  href={item.demoUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {item.sourceName}
                                </a>
                                <div className="flex gap-2">
                                  <EvidenceTierBadge tier={item.evidenceTier} />
                                  <EvidenceKindTag kind={item.evidenceKind} />
                                </div>
                                <blockquote className="whitespace-pre-wrap break-words">
                                  {item.excerpt}
                                </blockquote>
                              </div>
                            ))
                          ) : (
                            <p className="text-muted-foreground">该规则暂无关联证据。</p>
                          )}
                          <h5 className="font-medium">全版本历史</h5>
                          <ol className="ml-3 space-y-2 border-l border-border pl-3">
                            {versions.map((item) => (
                              <li key={item.version}>
                                <p>
                                  v{item.version} · {statusLabel[item.status]} · {item.createdAt}
                                </p>
                                {item.decision && (
                                  <p className="text-muted-foreground">
                                    {item.decision.reviewer} · {item.decision.rationale}
                                  </p>
                                )}
                              </li>
                            ))}
                          </ol>
                        </>
                      )}
                      {record.status !== 'revoked' && (
                        <form
                          onSubmit={(event) => {
                            event.preventDefault();
                            void decide(record, record.status === 'pending' ? 'confirmed' : 'revoked');
                          }}
                          className="space-y-2"
                        >
                          <label className="block">
                            <span className="mb-1 block">审核理由</span>
                            <input
                              className={`w-full ${control}`}
                              maxLength={500}
                              disabled={readOnly || saving}
                              value={rationale}
                              onChange={(event) => setRationale(event.target.value)}
                              required
                            />
                          </label>
                          <button
                            type="submit"
                            className={control}
                            disabled={readOnly || saving || !rationale.trim()}
                          >
                            {record.status === 'pending' ? '确认规则' : '撤销规则'}
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        ) : (
          !loading && (
            <div className="rounded-2xl border border-dashed border-border bg-card px-5 py-8 text-center">
              <p className="text-[13px] font-medium">当前筛选下还没有经验规则</p>
              <p className="text-muted-foreground mx-auto mt-1 max-w-xl text-[12px] leading-relaxed">
                在「冲突审核」完成一次人工裁决并说明理由后，可把可复用的判断沉淀为经验；也可以直接新增一条后端经验规则。
              </p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  className="bg-primary text-primary-foreground inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[12px] font-medium hover:opacity-90"
                  onClick={() => {
                    window.location.hash = '#/review';
                  }}
                >
                  前往冲突审核 <ArrowRight className="size-3.5" />
                </button>
                {!readOnly && (
                  <button type="button" className={control} onClick={startCreate}>
                    <span className="inline-flex items-center gap-1">
                      <Plus className="size-3.5" /> 新增经验规则
                    </span>
                  </button>
                )}
              </div>
            </div>
          )
        )}
      </section>

      <section
        aria-labelledby="reliability-heading"
        className="space-y-3 rounded-2xl border border-border bg-card p-4"
      >
        <h3 id="reliability-heading" className="flex items-center gap-1.5 font-semibold text-[14px]">
          <ShieldCheck className="text-primary size-4" /> 来源反馈可信度
        </h3>
        <p className="text-muted-foreground">
          评分基于仍生效的人工反馈。暂无人工调整记录时，使用默认初始可信度。
        </p>
        {!auth.user ? (
          <p className="text-muted-foreground">登录工作台后可读取来源可信度评分。</p>
        ) : loading ? (
          <p role="status" className="text-muted-foreground">
            正在加载来源可信度…
          </p>
        ) : reliability.length ? (
          <div className="overflow-x-auto">
            <table aria-label="来源可信度评分表" className="w-full border-y border-border text-left">
              <thead className="text-muted-foreground">
                <tr>
                  {['来源', '有效', '无效', '合计', 'Beta 评分'].map((label) => (
                    <th key={label} scope="col" className="px-2 py-2 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {reliability.map((item) => (
                  <tr key={item.source_id}>
                    <th scope="row" className="px-2 py-2 font-medium">
                      {item.source_name} <span className="text-muted-foreground">{item.domain}</span>
                    </th>
                    {[
                      item.valid_count,
                      item.invalid_count,
                      item.feedback_total,
                      item.beta_score.toFixed(3),
                    ].map((value, index) => (
                      <td className="px-2 py-2 font-mono-num" key={index}>
                        {value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-muted-foreground">当前工作区暂无来源。</p>
        )}
      </section>
    </div>
  );
}

export function ExperiencePage({
  onNavigate,
}: {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}) {
  return (
    <AdminShell active="settings" onNavigate={onNavigate}>
      <div className="mb-6">
        <h1 className="text-[26px] font-bold leading-tight tracking-tight sm:text-[30px]">经验与可信度</h1>
        <p className="text-muted-foreground mt-2 max-w-3xl text-[13.5px] leading-relaxed">
          管理人工确认的审核经验规则，查看来源可信度评分，并跟踪经验从裁决、提炼到召回生效的学习闭环。
        </p>
      </div>
      <ExperienceSettingsPanel />
    </AdminShell>
  );
}
