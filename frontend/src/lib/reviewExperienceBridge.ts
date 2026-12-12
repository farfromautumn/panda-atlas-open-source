import {
  createBackendExperience,
  updateBackendExperience,
  type BackendExperienceRule,
} from './opsExperienceBridge';

export const EXPERIENCE_STORAGE_KEY = 'panda_workbench_experience_rules_v1';
export const EXPERIENCE_UPDATED_EVENT = 'panda-experience-rules-updated';

export type ExperienceScope =
  | '身份核验 · 审核 Agent'
  | '检索策略 · 检索 Agent'
  | '事实核验 · 审核 Agent'
  | '来源可信度 · 全局策略';

export const EXPERIENCE_SCOPES: ExperienceScope[] = [
  '身份核验 · 审核 Agent',
  '检索策略 · 检索 Agent',
  '事实核验 · 审核 Agent',
  '来源可信度 · 全局策略',
];

export interface LocalExperienceRule {
  id: string;
  title: string;
  rule: string;
  scope: ExperienceScope;
  sourceLabel: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string;
  actionType?: string;
  status: 'confirmed' | 'pending' | 'revoked';
  syncState: 'local_workbench' | 'synced_backend';
  createdAt: string;
  updatedAt: string;
  reviewer?: string;
}

export interface ExperienceCardSource {
  id: string;
  panda_name?: string | null;
  studbook_id?: string | null;
  category?: string | null;
  conflict_type?: string | null;
  action?: string | null;
  rationale?: string | null;
  field_label?: string | null;
}

export interface ExperienceDraft {
  title: string;
  rule: string;
  scope: ExperienceScope;
  sourceLabel: string;
  conflictId: string;
  pandaName?: string;
  studbookId?: string;
  actionType?: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  location: '现居地',
  gender: '性别',
  birth: '出生日期',
  identity: '身份',
  kinship: '亲属关系',
  event: '事件',
  other: '事实',
};

function clean(value?: string | null): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function rationaleSuffix(rationale?: string | null): string {
  const text = clean(rationale);
  if (!text) return '';
  const clipped = text.length > 120 ? `${text.slice(0, 120)}…` : text;
  return `本次审核理由：${clipped}`;
}

export function buildExperienceDraftFromCard(card: ExperienceCardSource): ExperienceDraft {
  try {
    const pandaName = clean(card.panda_name) || undefined;
    const studbookId = clean(card.studbook_id) || undefined;
    const category = clean(card.category);
    const fieldLabel = clean(card.field_label) || CATEGORY_LABELS[category] || '事实';
    const identity = card.conflict_type === 'identity_mismatch' || category === 'identity';
    const keepingBaseline = card.action === 'keep_baseline';
    const rationale = rationaleSuffix(card.rationale);

    let title: string;
    let rule: string;
    let scope: ExperienceScope;

    if (identity) {
      title = '区分同名熊猫的身份';
      rule = [
        '遇到同名或身份存疑的熊猫时，先交叉核对谱系号、出生日期与历史所在地，线索无法闭环就保留原记录并标记待核实，不能仅凭同名合并档案。',
        rationale,
      ].filter(Boolean).join('');
      scope = '身份核验 · 审核 Agent';
    } else if (keepingBaseline) {
      title = '冲突字段优先采信官方与底库基准';
      rule = [
        `${fieldLabel}出现不一致时，优先采信 A 类官方来源与底库基准；新来源缺少更高等级证据时保留原记录。`,
        rationale,
      ].filter(Boolean).join('');
      scope = '事实核验 · 审核 Agent';
    } else {
      title = `处理${fieldLabel}冲突时先核对原文与底库`;
      rule = [
        `处理${fieldLabel}类候选修订时，先并列核对原文证据与底库差异，再按 A/B 类来源等级决定采纳、保留或标记待核实。`,
        rationale,
      ].filter(Boolean).join('');
      scope = card.conflict_type === 'multi_source_competing'
        ? '来源可信度 · 全局策略'
        : '事实核验 · 审核 Agent';
    }

    return {
      title,
      rule,
      scope,
      sourceLabel: `本次人工审核记录（${pandaName || '未命名个体'}）`,
      conflictId: card.id,
      ...(pandaName ? { pandaName } : {}),
      ...(studbookId ? { studbookId } : {}),
      ...(card.action ? { actionType: card.action } : {}),
    };
  } catch {
    return {
      title: '保留本次人工审核的判断依据',
      rule: '遇到同类冲突时，先并列核对原文证据与底库记录，再决定采纳、保留或标记待核实。',
      scope: '事实核验 · 审核 Agent',
      sourceLabel: '本次人工审核记录',
      conflictId: card?.id || 'unknown',
      ...(card?.action ? { actionType: card.action } : {}),
    };
  }
}

export function readLocalExperienceRules(): LocalExperienceRule[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(EXPERIENCE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LocalExperienceRule =>
        Boolean(item) && typeof item === 'object' &&
        typeof (item as LocalExperienceRule).id === 'string' &&
        typeof (item as LocalExperienceRule).title === 'string' &&
        typeof (item as LocalExperienceRule).rule === 'string',
    );
  } catch {
    return [];
  }
}

export function upsertLocalExperienceRule(rule: LocalExperienceRule): LocalExperienceRule[] {
  const existing = readLocalExperienceRules();
  const next = existing.some((item) => item.id === rule.id)
    ? existing.map((item) => (item.id === rule.id ? rule : item))
    : [...existing, rule];
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(EXPERIENCE_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    return existing;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(EXPERIENCE_UPDATED_EVENT));
  }
  return next;
}

export interface SaveExperienceInput {
  experienceId?: string;
  expectedVersion?: number;
  title: string;
  rule: string;
  scope: ExperienceScope;
  sourceLabel: string;
  conflictId?: string;
  pandaName?: string;
  studbookId?: string;
  actionType?: string;
  reviewer?: string;
}

/** Persist a review experience to the backend policy store (create or versioned update). */
export async function saveExperienceRuleToBackend(
  input: SaveExperienceInput,
): Promise<BackendExperienceRule> {
  if (input.experienceId && input.expectedVersion !== undefined) {
    return updateBackendExperience(input.experienceId, {
      expectedVersion: input.expectedVersion,
      title: input.title,
      rule: input.rule,
      scope: input.scope,
      sourceLabel: input.sourceLabel,
      reviewer: input.reviewer,
    });
  }
  return createBackendExperience({
    title: input.title,
    rule: input.rule,
    scope: input.scope,
    sourceLabel: input.sourceLabel,
    conflictId: input.conflictId,
    pandaName: input.pandaName,
    studbookId: input.studbookId,
    actionType: input.actionType,
    reviewer: input.reviewer,
    status: 'confirmed',
  });
}
