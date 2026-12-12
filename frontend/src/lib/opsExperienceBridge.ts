import { getApiBaseUrl } from '../services/config';
import { sessionStore } from '../services/sessionStore';

export const EXPERIENCE_STORAGE_KEY = 'panda_workbench_experience_rules_v1';
export const EXPERIENCE_UPDATED_EVENT = 'panda-experience-rules-updated';

export type ExperienceScope =
  | '身份核验 · 审核 Agent'
  | '检索策略 · 检索 Agent'
  | '事实核验 · 审核 Agent'
  | '来源可信度 · 全局策略';

export interface LocalExperienceRule {
  id: string;
  title: string;
  rule: string;
  scope: ExperienceScope;
  sourceLabel: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string | null;
  actionType?: string;
  status: 'confirmed' | 'pending' | 'revoked';
  syncState: 'local_workbench' | 'synced_backend';
  createdAt: string;
  updatedAt: string;
  reviewer?: string;
}

export interface LocalExperienceRuleInput {
  title: string;
  rule: string;
  scope: ExperienceScope;
  sourceLabel?: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string | null;
  actionType?: string;
  status?: LocalExperienceRule['status'];
  syncState?: LocalExperienceRule['syncState'];
  reviewer?: string;
}

export type LocalExperienceRulePatch = Partial<
  Pick<
    LocalExperienceRule,
    | 'title'
    | 'rule'
    | 'scope'
    | 'sourceLabel'
    | 'conflictId'
    | 'pandaName'
    | 'studbookId'
    | 'actionType'
    | 'status'
    | 'syncState'
    | 'reviewer'
  >
>;

const SCOPES: ExperienceScope[] = [
  '身份核验 · 审核 Agent',
  '检索策略 · 检索 Agent',
  '事实核验 · 审核 Agent',
  '来源可信度 · 全局策略',
];

const STATUSES: Array<LocalExperienceRule['status']> = ['confirmed', 'pending', 'revoked'];
const SYNC_STATES: Array<LocalExperienceRule['syncState']> = ['local_workbench', 'synced_backend'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function normalizeRule(value: unknown): LocalExperienceRule | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id);
  const title = optionalString(value.title);
  const rule = optionalString(value.rule);
  const scope = value.scope as ExperienceScope;
  const status = value.status as LocalExperienceRule['status'];
  const syncState = value.syncState as LocalExperienceRule['syncState'];
  const createdAt = optionalString(value.createdAt);
  const updatedAt = optionalString(value.updatedAt);
  if (!id || !title || !rule || !SCOPES.includes(scope) || !createdAt || !updatedAt) return null;
  if (!STATUSES.includes(status) || !SYNC_STATES.includes(syncState)) return null;
  return {
    id,
    title,
    rule,
    scope,
    sourceLabel: optionalString(value.sourceLabel) ?? '工作台人工确认',
    conflictId: optionalString(value.conflictId),
    pandaName: optionalString(value.pandaName),
    studbookId:
      typeof value.studbookId === 'string' || value.studbookId === null
        ? (value.studbookId as string | null)
        : undefined,
    actionType: optionalString(value.actionType),
    status,
    syncState,
    createdAt,
    updatedAt,
    reviewer: optionalString(value.reviewer),
  };
}

export function readLocalExperienceRules(): LocalExperienceRule[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(EXPERIENCE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => normalizeRule(item))
      .filter((item): item is LocalExperienceRule => item !== null);
  } catch {
    return [];
  }
}

function persistLocalExperienceRules(rules: LocalExperienceRule[]): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(EXPERIENCE_STORAGE_KEY, JSON.stringify(rules));
    window.dispatchEvent(new CustomEvent(EXPERIENCE_UPDATED_EVENT));
    return true;
  } catch {
    return false;
  }
}

function newRuleId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `local_${crypto.randomUUID()}`;
    }
  } catch {
    // fall through to time-based id
  }
  return `local_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createLocalExperienceRule(input: LocalExperienceRuleInput): LocalExperienceRule | null {
  try {
    if (!input.title.trim() || !input.rule.trim() || !SCOPES.includes(input.scope)) return null;
    const now = new Date().toISOString();
    const rule: LocalExperienceRule = {
      id: newRuleId(),
      title: input.title.trim(),
      rule: input.rule.trim(),
      scope: input.scope,
      sourceLabel: input.sourceLabel?.trim() || '工作台人工确认',
      conflictId: input.conflictId,
      pandaName: input.pandaName,
      studbookId: input.studbookId,
      actionType: input.actionType,
      status: input.status ?? 'confirmed',
      syncState: input.syncState ?? 'local_workbench',
      createdAt: now,
      updatedAt: now,
      reviewer: input.reviewer,
    };
    const existing = readLocalExperienceRules();
    if (!persistLocalExperienceRules([rule, ...existing])) return null;
    return rule;
  } catch {
    return null;
  }
}

export function updateLocalExperienceRule(
  id: string,
  patch: LocalExperienceRulePatch,
): LocalExperienceRule | null {
  try {
    const existing = readLocalExperienceRules();
    const current = existing.find((item) => item.id === id);
    if (!current) return null;
    const next: LocalExperienceRule = {
      ...current,
      ...patch,
      title: patch.title !== undefined ? patch.title.trim() || current.title : current.title,
      rule: patch.rule !== undefined ? patch.rule.trim() || current.rule : current.rule,
      scope: patch.scope && SCOPES.includes(patch.scope) ? patch.scope : current.scope,
      sourceLabel:
        patch.sourceLabel !== undefined
          ? patch.sourceLabel.trim() || current.sourceLabel
          : current.sourceLabel,
      updatedAt: new Date().toISOString(),
    };
    const rules = existing.map((item) => (item.id === id ? next : item));
    if (!persistLocalExperienceRules(rules)) return null;
    return next;
  } catch {
    return null;
  }
}

export function deleteLocalExperienceRule(id: string): boolean {
  try {
    const existing = readLocalExperienceRules();
    const rules = existing.filter((item) => item.id !== id);
    if (rules.length === existing.length) return false;
    return persistLocalExperienceRules(rules);
  } catch {
    return false;
  }
}

export function subscribeLocalExperienceRules(
  listener: (rules: LocalExperienceRule[]) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const notify = () => {
    try {
      listener(readLocalExperienceRules());
    } catch {
      // listener failures must not break other subscribers
    }
  };
  window.addEventListener(EXPERIENCE_UPDATED_EVENT, notify);
  window.addEventListener('storage', notify);
  notify();
  return () => {
    window.removeEventListener(EXPERIENCE_UPDATED_EVENT, notify);
    window.removeEventListener('storage', notify);
  };
}

/* ------------------------------------------------------------------ backend */

export interface BackendExperienceRule {
  id: string;
  version: number;
  status: LocalExperienceRule['status'];
  scope: ExperienceScope;
  title: string;
  rule: string;
  keywords: string[];
  sourceLabel: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string | null;
  actionType?: string;
  reviewer?: string;
  recallCount: number;
  lastRecalledAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BackendExperienceRecall {
  id: string;
  experienceId: string;
  experienceTitle?: string | null;
  scope?: string | null;
  runId?: string | null;
  caseId?: string | null;
  actor?: string | null;
  matchedReason?: string | null;
  createdAt: string;
}

export interface BackendExperienceSummary {
  confirmedCount: number;
  pendingCount: number;
  revokedCount: number;
  totalRecalls: number;
  recentRecalls: BackendExperienceRecall[];
}

export interface BackendExperienceCreateInput {
  title: string;
  rule: string;
  scope: ExperienceScope;
  keywords?: string[];
  sourceLabel?: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string | null;
  actionType?: string;
  reviewer?: string;
  status?: LocalExperienceRule['status'];
}

export interface BackendExperiencePatchInput {
  expectedVersion: number;
  title?: string;
  rule?: string;
  scope?: ExperienceScope;
  status?: LocalExperienceRule['status'];
  keywords?: string[];
  sourceLabel?: string;
  actionType?: string;
  reviewer?: string;
}

export interface BackendExperienceDraft {
  title: string;
  rule: string;
  scope: ExperienceScope;
  keywords: string[];
  sourceLabel: string;
  sourceConflictId?: string | null;
  sourcePandaName?: string | null;
  sourceStudbookId?: string | null;
  actionType?: string | null;
  existingExperienceId?: string | null;
}

interface RawExperience {
  id: string;
  version: number;
  status: LocalExperienceRule['status'];
  scope: ExperienceScope;
  title: string;
  rule: string;
  keywords?: string[];
  source_label?: string | null;
  source_conflict_id?: string | null;
  source_panda_name?: string | null;
  source_studbook_id?: string | null;
  action_type?: string | null;
  reviewer?: string | null;
  recall_count?: number;
  last_recalled_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface RawSummary {
  confirmed_count?: number;
  pending_count?: number;
  revoked_count?: number;
  total_recalls?: number;
  recent_recalls?: Array<{
    id: string;
    experience_id: string;
    experience_title?: string | null;
    scope?: string | null;
    run_id?: string | null;
    case_id?: string | null;
    actor?: string | null;
    matched_reason?: string | null;
    created_at: string;
  }>;
}

interface RawDraft {
  title: string;
  rule: string;
  scope: ExperienceScope;
  keywords?: string[];
  source_label?: string | null;
  source_conflict_id?: string | null;
  source_panda_name?: string | null;
  source_studbook_id?: string | null;
  action_type?: string | null;
  existing_experience_id?: string | null;
}

export class ExperienceApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ExperienceApiError';
    this.status = status;
    this.code = code;
  }
}

const FALLBACK_HTTP_STATUS = 0;

function isBackendFallback(error: unknown): boolean {
  if (!(error instanceof ExperienceApiError)) return false;
  return (
    error.status === FALLBACK_HTTP_STATUS ||
    error.code === 'mirror_read_only' ||
    error.code === 'network_unreachable'
  );
}

function parseErrorDetail(payload: unknown, status: number): { code: string; message: string } {
  if (payload && typeof payload === 'object' && 'detail' in payload) {
    const detail = (payload as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail.trim()) {
      return { code: detail, message: experienceErrorMessage(detail, status) };
    }
  }
  return { code: `http_${status}`, message: experienceErrorMessage('', status) };
}

function experienceErrorMessage(code: string, status: number): string {
  if (code === 'mirror_read_only') return '当前为只读镜像环境，经验规则需要在主工作台保存。';
  if (code === 'experience_version_conflict') return '这条经验已被其他人更新，请刷新后重试。';
  if (code === 'experience_write_forbidden' || code === 'viewer_read_only') {
    return '只读账号无法写入经验规则，请使用审核员或管理员账号。';
  }
  if (status === 401) return '登录状态已失效，请重新登录后再保存经验。';
  if (status === 404) return '经验规则不存在或已被删除。';
  if (status === 422) return '经验内容不完整或格式不正确，请检查后重试。';
  return `保存经验失败（HTTP ${status}）。`;
}

async function experienceRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const { accessToken } = sessionStore.getSnapshot().auth;
  const headers = new Headers(init.headers ?? {});
  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, { ...init, headers });
  } catch {
    throw new ExperienceApiError(
      FALLBACK_HTTP_STATUS,
      'network_unreachable',
      '后端经验库暂时不可达，已暂存在本地。',
    );
  }

  let payload: unknown = null;
  if (response.status !== 204) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const { code, message } = parseErrorDetail(payload, response.status);
    throw new ExperienceApiError(response.status, code, message);
  }
  return payload as T;
}

function mapExperience(raw: RawExperience): BackendExperienceRule {
  return {
    id: raw.id,
    version: raw.version,
    status: raw.status,
    scope: raw.scope,
    title: raw.title,
    rule: raw.rule,
    keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
    sourceLabel: raw.source_label || '后端策略库',
    conflictId: raw.source_conflict_id ?? undefined,
    pandaName: raw.source_panda_name ?? undefined,
    studbookId: raw.source_studbook_id ?? undefined,
    actionType: raw.action_type ?? undefined,
    reviewer: raw.reviewer ?? undefined,
    recallCount: raw.recall_count ?? 0,
    lastRecalledAt: raw.last_recalled_at ?? null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function notifyExperienceChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(EXPERIENCE_UPDATED_EVENT));
  }
}

export function subscribeExperienceUpdates(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => listener();
  window.addEventListener(EXPERIENCE_UPDATED_EVENT, handler);
  window.addEventListener('storage', handler);
  return () => {
    window.removeEventListener(EXPERIENCE_UPDATED_EVENT, handler);
    window.removeEventListener('storage', handler);
  };
}

export async function listBackendExperiences(params: {
  status?: LocalExperienceRule['status'];
  scope?: ExperienceScope;
} = {}): Promise<BackendExperienceRule[]> {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.scope) query.set('scope', params.scope);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const items = await experienceRequest<RawExperience[]>(`/api/v1/research/experiences${suffix}`);
  return items.map(mapExperience);
}

export async function createBackendExperience(
  input: BackendExperienceCreateInput,
): Promise<BackendExperienceRule> {
  const raw = await experienceRequest<RawExperience>('/api/v1/research/experiences', {
    method: 'POST',
    body: JSON.stringify({
      title: input.title,
      rule: input.rule,
      scope: input.scope,
      keywords: input.keywords,
      source_label: input.sourceLabel,
      conflict_id: input.conflictId,
      panda_name: input.pandaName,
      studbook_id: input.studbookId ?? undefined,
      action_type: input.actionType,
      reviewer: input.reviewer,
      status: input.status,
    }),
  });
  notifyExperienceChanged();
  return mapExperience(raw);
}

export async function updateBackendExperience(
  experienceId: string,
  input: BackendExperiencePatchInput,
): Promise<BackendExperienceRule> {
  const raw = await experienceRequest<RawExperience>(
    `/api/v1/research/experiences/${encodeURIComponent(experienceId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        expected_version: input.expectedVersion,
        title: input.title,
        rule: input.rule,
        scope: input.scope,
        status: input.status,
        keywords: input.keywords,
        source_label: input.sourceLabel,
        action_type: input.actionType,
        reviewer: input.reviewer,
      }),
    },
  );
  notifyExperienceChanged();
  return mapExperience(raw);
}

export async function deleteBackendExperience(experienceId: string): Promise<boolean> {
  const result = await experienceRequest<{ deleted?: boolean }>(
    `/api/v1/research/experiences/${encodeURIComponent(experienceId)}`,
    { method: 'DELETE' },
  );
  notifyExperienceChanged();
  return Boolean(result?.deleted);
}

export async function fetchExperienceSummary(): Promise<BackendExperienceSummary> {
  const raw = await experienceRequest<RawSummary>('/api/v1/research/experiences/summary');
  return {
    confirmedCount: raw.confirmed_count ?? 0,
    pendingCount: raw.pending_count ?? 0,
    revokedCount: raw.revoked_count ?? 0,
    totalRecalls: raw.total_recalls ?? 0,
    recentRecalls: (raw.recent_recalls ?? []).map((item) => ({
      id: item.id,
      experienceId: item.experience_id,
      experienceTitle: item.experience_title ?? null,
      scope: item.scope ?? null,
      runId: item.run_id ?? null,
      caseId: item.case_id ?? null,
      actor: item.actor ?? null,
      matchedReason: item.matched_reason ?? null,
      createdAt: item.created_at,
    })),
  };
}

export async function draftExperienceFromConflict(
  conflictId: string,
): Promise<BackendExperienceDraft> {
  const raw = await experienceRequest<RawDraft>(
    `/api/v1/research/experiences/draft-from-conflict/${encodeURIComponent(conflictId)}`,
    { method: 'POST' },
  );
  return {
    title: raw.title,
    rule: raw.rule,
    scope: raw.scope,
    keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
    sourceLabel: raw.source_label || '本次人工审核记录',
    sourceConflictId: raw.source_conflict_id ?? null,
    sourcePandaName: raw.source_panda_name ?? null,
    sourceStudbookId: raw.source_studbook_id ?? null,
    actionType: raw.action_type ?? null,
    existingExperienceId: raw.existing_experience_id ?? null,
  };
}

export { isBackendFallback as isExperienceBackendFallback };
