const INTERNAL_COPY_RULES: Array<[RegExp, string]> = [
  [/\bpanda_[0-9a-z]+\b/gi, '底库档案'],
  [/\bconf_[0-9a-z]+\b/gi, '本条冲突'],
  [/\bcase_[0-9a-z]+\b/gi, '当前核验记录'],
  [/\bmatched_single\b/gi, '已匹配单一档案'],
  [/\breview_brief\b/gi, '审核摘要'],
  [/[（(]?\badmin\s*\/\s*reviewer\b[）)]?/gi, '审核人员'],
  [/\bgap\b/gi, '信息缺口'],
  [/\bagent_trace\b/gi, '核验轨迹'],
  [/\bdie_time\b/g, '死亡日期'],
  [/\bambiguous_identity\b/g, '身份尚不明确'],
  [/\bclaim_ungrounded\b/g, '主张缺少原文支撑'],
  [/\bfact[12]\b/g, '采集线索'],
  [/\bunlisted_individual_candidate\b/g, '未收录个体候选'],
  [/\bA_official\b/g, 'A 类官方权威来源'],
  [/\bB_media\b/g, 'B 类媒体补充来源'],
  [/\bC_community\b/g, 'B 类民间补充来源'],
  [/\bA_verified\b/g, '已验证原文'],
  [/\bB_inferred\b/g, '推断补全'],
  [/\bC_unverified\b/g, '待核实'],
];

export function publicCopy(value: string): string {
  return INTERNAL_COPY_RULES.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    value,
  );
}

const DISPLAY_TEXT_FIELDS = new Set([
  'analysis_reason', 'answer', 'baseline_summary', 'candidate_summary',
  'chosen_statement', 'description', 'draft_rationale', 'fact_statement', 'label', 'message',
  'rationale', 'reason', 'recommended_statement', 'summary', 'title',
]);

export function sanitizePublicCopy<T>(value: T, field?: string): T {
  if (typeof value === 'string') {
    return field && DISPLAY_TEXT_FIELDS.has(field) ? publicCopy(value) as T : value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizePublicCopy(item, field)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizePublicCopy(item, key)]),
    ) as T;
  }
  return value;
}
