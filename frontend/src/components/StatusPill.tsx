import React from 'react';
import {
  AgentVerdict,
  EvidenceKind,
  EvidenceTier,
  HumanReviewStatus,
  RiskFlag,
  RiskLevel,
} from '../types/verification';

const VERDICT_META: Record<AgentVerdict, { label: string; colorClass: string }> = {
  conflict: {
    label: '有冲突',
    colorClass: 'text-[var(--status-conflict)] font-medium',
  },
  update: {
    label: '有更新',
    colorClass: 'text-[var(--status-update)] font-medium',
  },
  insufficient: {
    label: '待核实',
    colorClass: 'text-[var(--status-verify)] font-medium',
  },
  unchanged: {
    label: '无变化',
    colorClass: 'text-[var(--status-unchanged)]',
  },
};

export const VerdictTag: React.FC<{ verdict: AgentVerdict }> = ({ verdict }) => {
  const { label, colorClass } = VERDICT_META[verdict];
  return <span className={`text-[13px] leading-none whitespace-nowrap ${colorClass}`}>{label}</span>;
};

const HUMAN_STATUS_META: Record<HumanReviewStatus, { label: string; colorClass: string }> = {
  pending_confirm: { label: '可批量确认', colorClass: 'text-[var(--ink-secondary)]' },
  needs_field_review: { label: '待审核', colorClass: 'text-[var(--ink-primary)]' },
  needs_adjudication: { label: '待裁决', colorClass: 'text-[var(--ink-primary)] font-medium' },
  unprocessed: { label: '待处理', colorClass: 'text-[var(--ink-secondary)]' },
  accepted: { label: '已接受', colorClass: 'text-[var(--status-update)] font-medium' },
  rejected: { label: '已退回', colorClass: 'text-[var(--status-conflict)] font-medium' },
  deferred: { label: '已待考', colorClass: 'text-[var(--status-verify)] font-medium' },
  needs_recheck: { label: '待补检', colorClass: 'text-[var(--status-verify)] font-medium' },
};

export const HumanStatusLabel: React.FC<{ status: HumanReviewStatus }> = ({ status }) => {
  const m = HUMAN_STATUS_META[status] ?? HUMAN_STATUS_META.unprocessed;
  return <span className={`text-[13px] whitespace-nowrap ${m.colorClass}`}>{m.label}</span>;
};

const TIER_META: Record<EvidenceTier, { label: string; colorClass: string }> = {
  A_verified: { label: '已交叉核实', colorClass: 'text-[var(--status-update)]' },
  B_inferred: { label: '待交叉核实', colorClass: 'text-[var(--status-verify)]' },
  C_unverified: { label: '待核实', colorClass: 'text-[var(--ink-secondary)]' },
};

export const EvidenceTierBadge: React.FC<{ tier?: EvidenceTier }> = ({ tier }) => {
  if (!tier) return null;
  const meta = TIER_META[tier];
  return (
    <span
      title="判定口径草案，待机构确认"
      className={`text-[11.5px] font-medium leading-none whitespace-nowrap cursor-help ${meta.colorClass}`}
    >
      {meta.label}
    </span>
  );
};

const KIND_META: Record<EvidenceKind, { label: string; colorClass: string }> = {
  fetched_evidence: { label: '原文抓取证据', colorClass: 'text-[var(--ink-primary)]' },
  search_snippet: { label: '搜索摘要', colorClass: 'text-[var(--status-verify)]' },
  test_fixture: { label: '测试夹具', colorClass: 'text-[var(--ink-secondary)]' },
};

export const EvidenceKindTag: React.FC<{ kind?: EvidenceKind }> = ({ kind }) => {
  const meta = KIND_META[kind ?? 'fetched_evidence'];
  return (
    <span
      className={`text-[11.5px] px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-white whitespace-nowrap ${meta.colorClass}`}
    >
      {meta.label}
    </span>
  );
};

export const RISK_FLAG_LABELS: Record<RiskFlag, string> = {
  studbook_name_conflict: '谱系号与名字冲突',
  multi_version_conflict: '同一事件多版本冲突',
  sensitive_identity_pii: '涉及未成年人或农户敏感身份',
  sensitive_precise_location: '涉及精确地理位置',
};

export const RiskRedlineBar: React.FC<{
  riskLevel?: RiskLevel;
  riskFlags?: RiskFlag[];
}> = ({ riskLevel, riskFlags = [] }) => {
  if (riskLevel !== 'mandatory_human_review' && riskFlags.length === 0) {
    return null;
  }

  return (
    <div
      role="alert"
      className="px-3 py-2 border border-[var(--status-conflict)]/35 rounded-[4px] bg-white text-[12px] leading-snug"
    >
      <span className="font-semibold text-[var(--status-conflict)]">
        {riskLevel === 'mandatory_human_review' ? '必须人工复核' : '高风险提示'}
      </span>
      {riskFlags.length > 0 && (
        <span className="text-[var(--ink-primary)]">
          {' · '}
          {riskFlags.map((flag) => RISK_FLAG_LABELS[flag] ?? flag).join('、')}
        </span>
      )}
    </div>
  );
};
