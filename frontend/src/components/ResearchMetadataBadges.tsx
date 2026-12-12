import React from 'react';

export const RESEARCH_FIELD_LABELS: Record<string, string> = {
  name: '姓名',
  studbook_id: '谱系号',
  gender: '性别',
  current_location: '现居地',
  transfer_date: '迁移日期',
  subject_anchored: '已关联单一档案',
  unlisted_individual_candidate: '疑似未收录新个体',
  events: '生平事件',
  location: '场馆/地点',
  birth_date: '出生日期',
  aliases: '别名',
  event_date: '事件日期',
  event: '动态事件',
  kinship: '亲缘关系',
  summary: '综合摘要',
  birth_place: '出生地',
  die_time: '去世日期',
  death_date: '去世日期',
  gender_zh: '性别',
  location_zh: '现居地',
  base_summary: '档案简介',
  birthplace_legacy_id: '出生地编号',
  offspring_birth_year: '子代出生年份',
  offspring_gender: '子代性别',
};

export function translateResearchValue(value: string): string {
  return value
    .replace(/\bfemale\b/gi, '雌性')
    .replace(/\bmale\b/gi, '雄性')
    .replace(/\bfemelle\b/gi, '雌性')
    .replace(/\bmâle\b/gi, '雄性');
}

export function getResearchFieldLabel(field: string): string {
  return RESEARCH_FIELD_LABELS[field] ?? field;
}

export function formatResearchDateTime(raw: string | null | undefined): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

interface SemanticTimeBadgesProps {
  eventTime?: string | null;
  validFrom?: string | null;
  publishedAt?: string | null;
  publishedOn?: string | null;
}

export const SemanticTimeBadges: React.FC<SemanticTimeBadgesProps> = ({
  eventTime,
  validFrom,
  publishedAt,
  publishedOn,
}) => {
  const effectivePublished = publishedAt ?? publishedOn ?? null;
  const badges: Array<{ label: string; value: string; surface?: 'white' }> = [];
  if (eventTime) badges.push({ label: '事件发生时间', value: eventTime });
  if (validFrom) badges.push({ label: '事实有效时间', value: validFrom });
  if (effectivePublished) {
    badges.push({ label: '来源发布时间', value: effectivePublished, surface: 'white' });
  }
  if (badges.length === 0) {
    badges.push({ label: '时间信息', value: '未注明' });
  }
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-[11.5px] font-mono-num text-[var(--ink-secondary)]"
      data-testid="semantic-time-badges"
    >
      {badges.map((badge) => (
        <span
          key={badge.label}
          className={`px-2 py-0.5 rounded-[3px] border border-[var(--border-hairline)] ${
            badge.surface === 'white' ? 'bg-white' : 'bg-[var(--surface-subtle)]'
          }`}
        >
          {badge.label}：{badge.value}
        </span>
      ))}
    </div>
  );
};

interface StructuredFieldsTagsProps {
  fields?: Record<string, unknown> | null;
  excludeKeys?: string[];
}

export const StructuredFieldsTags: React.FC<StructuredFieldsTagsProps> = ({
  fields,
  excludeKeys = [],
}) => {
  if (!fields) return null;
  const entries = Object.entries(fields).filter(([key, val]) => {
    if (excludeKeys.includes(key)) return false;
    if (val === null || val === undefined || val === '') return false;
    if (Array.isArray(val) && val.length === 0) return false;
    return true;
  });
  if (entries.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 text-[11.5px]"
      data-testid="structured-fields-tags"
    >
      {entries.map(([key, val]) => {
        const displayVal = Array.isArray(val)
          ? val.join('、')
          : typeof val === 'object'
            ? JSON.stringify(val)
            : String(val);
        const translatedVal = translateResearchValue(displayVal);
        return (
          <span
            key={key}
            className="px-2 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--ink-primary)]"
          >
            <span className="text-[var(--ink-secondary)]">{getResearchFieldLabel(key)}：</span>
            <span className="font-medium">{translatedVal}</span>
          </span>
        );
      })}
    </div>
  );
};
