import type { MockEvidence, VerificationRun } from '../types/verification';
import { V6_LABEL } from '../types/v6';
import { EvidenceKindTag, EvidenceTierBadge } from './StatusPill';

interface Props {
  current: VerificationRun;
  previous: VerificationRun;
  fieldKey: string;
}

function versions(run: VerificationRun, key: string) {
  const grouped = new Map<string, MockEvidence[]>();
  for (const item of run.fieldEvidence?.[key] ?? []) {
    const group = grouped.get(item.demoUrl) ?? [];
    group.push(item);
    grouped.set(item.demoUrl, group);
  }
  return grouped;
}

function EvidenceVersion({ items, other }: { items?: MockEvidence[]; other?: MockEvidence[] }) {
  if (!items?.length) return <p className="text-[var(--ink-secondary)]">该轮未记录该来源</p>;
  return items.map((item) => (
    <div key={item.id} className="space-y-1">
      <div className="flex flex-wrap gap-2">
        <EvidenceKindTag kind={item.evidenceKind} />
        <EvidenceTierBadge tier={item.evidenceTier} />
      </div>
      <a href={item.demoUrl} target="_blank" rel="noreferrer" className="underline">{item.sourceName}</a>
      <p className="whitespace-pre-wrap break-words leading-relaxed">{item.excerpt}</p>
      <dl className="text-[var(--ink-secondary)]">
        <div>发布日期 <time>{item.publishedDate || '未记录'}</time></div>
        <div className="break-all">获取时间 <time>{item.retrievedAt ?? item.retrievedDate}</time></div>
      </dl>
      {other?.some((prior) => prior.evidenceKind === item.evidenceKind) &&
        !other.some((prior) => prior.evidenceKind === item.evidenceKind && prior.evidenceTier === item.evidenceTier) && (
        <p className="font-medium">证据等级有变化</p>
      )}
    </div>
  ));
}

export function EvidenceVersionComparison({ current, previous, fieldKey }: Props) {
  const latest = versions(current, fieldKey);
  const older = versions(previous, fieldKey);
  const urls = [...new Set([...latest.keys(), ...older.keys()])];
  return (
    <details id="v6-evidence-versions" className="mt-5 py-3 border-y border-[var(--border-hairline)] text-[13px]">
      <summary className="cursor-pointer font-medium">多版本证据与原文对比 <small className="font-normal text-[var(--ink-secondary)]">{V6_LABEL}</small></summary>
      <div className="mt-3">
        <div className="grid grid-cols-2 gap-3 font-medium border-b border-[var(--border-hairline)] pb-2">
          <span>第 {current.runNumber} 轮 · 最新</span>
          <span>第 {previous.runNumber} 轮 · 上一轮</span>
        </div>
        {urls.length === 0 && <p className="mt-2">两轮均未记录本字段的来源证据。</p>}
        {urls.map((url) => (
          <div key={url} className="grid grid-cols-2 gap-3 border-b border-[var(--border-hairline)] py-2.5">
            <div className="min-w-0 space-y-3"><EvidenceVersion items={latest.get(url)} other={older.get(url)} /></div>
            <div className="min-w-0 space-y-3"><EvidenceVersion items={older.get(url)} other={latest.get(url)} /></div>
          </div>
        ))}
      </div>
    </details>
  );
}
