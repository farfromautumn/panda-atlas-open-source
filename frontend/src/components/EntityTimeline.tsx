import { useEffect, useState } from 'react';
import { workbenchRepository } from '../services';
import type { Timeline } from '../types/v6';
import { V6_LABEL } from '../types/v6';
import { EvidenceKindTag, EvidenceTierBadge } from './StatusPill';

const precision = { year: '年', month: '月', day: '日', unknown: '时间未记录' };
const kinds: Record<string, string> = {
  birth: '出生', location: '居住与流转', sex: '性别记录', kinship: '亲缘与繁育',
  event: '事件', identity: '身份', other: '其他记录',
};

interface Props {
  batchId: string;
  entityKey: string;
  onClose: () => void;
  onSelect: (entryId: string, fieldKey: string) => void;
}

export function EntityTimeline({ batchId, entityKey, onClose, onSelect }: Props) {
  const [result, setResult] = useState<Timeline>();
  const [error, setError] = useState('');
  useEffect(() => {
    const api = workbenchRepository.v6;
    if (!api) return;
    let current = true;
    api.getTimeline(batchId, entityKey).then(
      (timeline) => { if (current) setResult(timeline); },
      (err: Error) => { if (current) setError(err.message); },
    );
    return () => { current = false; };
  }, [batchId, entityKey]);

  return (
    <aside aria-label="生平时间轴" className="max-h-[60dvh] w-full shrink-0 bg-white border-t xl:h-full xl:max-h-none xl:w-[360px] xl:border-l xl:border-t-0 border-[var(--border-hairline)] flex flex-col">
      <header className="h-12 px-5 flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)]">
        <h2 className="text-[14px] font-semibold">生平时间轴</h2>
        <button type="button" className="text-[13px] underline" onClick={onClose}>返回证据</button>
      </header>
      <div className="overflow-y-auto px-5 py-3 text-[13px] space-y-3">
        <p className="text-[var(--ink-secondary)]">{V6_LABEL}</p>
        {error && <p role="alert">{error}</p>}
        {!error && !result && <p role="status">正在加载生平事件…</p>}
        {result && <>
          <h3 className="font-semibold">{result.entity_name}</h3>
          {!result.events.length && <p>当前批次暂无事件。</p>}
          <ol className="border-l border-[var(--border-hairline)] pl-3 divide-y divide-[var(--border-hairline)]">
            {result.events.map((event, index) => (
              <li key={`${event.entry_id}:${event.fact_id}:${index}`} className="py-3 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-num font-medium">{event.date ? `${event.date} · 精确到${precision[event.time_precision]}` : precision.unknown}</span>
                  <EvidenceTierBadge tier={event.evidence_tier} />
                  {event.is_conflict && <span className="text-[var(--status-conflict)]">冲突</span>}
                </div>
                <p className="text-[var(--ink-secondary)]">{kinds[event.kind] ?? event.kind} · {event.category}</p>
                <p className="leading-relaxed break-words">{event.event_text}</p>
                <button type="button" onClick={() => onSelect(event.entry_id, event.field_key)} className="underline underline-offset-2">
                  定位陈述 · {event.source_sheet} 第 {event.source_row_index} 行
                </button>
                {event.sources.length === 0 && <p className="text-[var(--ink-secondary)]">原台账陈述，暂无对应 A/B 证据。</p>}
                {event.sources.map((item) => (
                  <details key={item.id} className="text-[var(--ink-secondary)]">
                    <summary className="cursor-pointer">{item.sourceName} · <EvidenceKindTag kind={item.evidenceKind} /></summary>
                    <blockquote className="my-1 whitespace-pre-wrap break-words">{item.excerpt}</blockquote>
                    <a href={item.demoUrl} target="_blank" rel="noreferrer" className="underline">查看来源</a>
                  </details>
                ))}
              </li>
            ))}
          </ol>
        </>}
      </div>
    </aside>
  );
}
