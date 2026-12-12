import React from 'react';
import { ExternalLink, Quote } from 'lucide-react';

export type EvidenceTone = 'source' | 'positive' | 'conflict' | 'excluded';

export interface AgentEvidenceNode {
  key: string;
  label: string;
  sublabel?: string;
  reason?: string;
  quote?: string;
  url?: string;
  meta?: string;
  tone: EvidenceTone;
}

interface EvidenceRelationGraphProps {
  targetLabel: string;
  targetSub: string;
  targetDetail: string;
  sources: AgentEvidenceNode[];
  candidates: AgentEvidenceNode[];
  selectedKey: string;
  onSelect: (key: string) => void;
}

const MAX_VISIBLE = 4;
const SOURCE_Y = 13;
const CENTER_Y = 50;
const CANDIDATE_Y = 87;

function positionX(index: number, count: number): number {
  if (count <= 1) return 50;
  return 12 + index * (76 / (count - 1));
}

function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url.replace(/^https?:\/\//, '').split('/')[0];
  }
}

function toneLabel(tone: EvidenceTone): string {
  if (tone === 'positive') return '重点候选';
  if (tone === 'conflict') return '存在矛盾';
  if (tone === 'excluded') return '已折叠排除';
  return '外部来源';
}

export const EvidenceRelationGraph: React.FC<EvidenceRelationGraphProps> = ({
  targetLabel,
  targetSub,
  targetDetail,
  sources,
  candidates,
  selectedKey,
  onSelect,
}) => {
  const visibleSources = sources.slice(0, MAX_VISIBLE);
  const visibleCandidates = candidates.slice(0, MAX_VISIBLE);
  const selected =
    selectedKey === 'center'
      ? null
      : [...sources, ...candidates].find((node) => node.key === selectedKey) ?? null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[13.5px] font-semibold">多源证据与实体关系</h3>
          <p className="agent-muted mt-0.5 text-[11.5px]">
            顶部为网页来源，底部为 904 候选与字段对照；点击节点查看原文或差异
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[10.5px]">
          <span className="agent-legend-dot tone-positive" /> 重点候选
          <span className="agent-legend-dot tone-conflict" /> 存在矛盾
          <span className="agent-legend-dot tone-excluded" /> 已排除
        </div>
      </div>

      <div className="agent-evidence-frame overflow-x-auto rounded-[6px] border">
        <div className="relative mx-auto h-[430px] min-w-[560px] max-w-[820px]">
          <svg
            viewBox="0 0 1000 500"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full"
            aria-hidden="true"
          >
            {visibleSources.map((source, index) => {
              const x = positionX(index, visibleSources.length) * 10;
              return (
                <line
                  key={`source-line-${source.key}`}
                  x1={500}
                  y1={250}
                  x2={x}
                  y2={80}
                  className={`agent-evidence-line ${
                    selectedKey === source.key ? 'is-active' : ''
                  }`}
                />
              );
            })}
            {visibleCandidates.map((candidate, index) => {
              const x = positionX(index, visibleCandidates.length) * 10;
              return (
                <line
                  key={`candidate-line-${candidate.key}`}
                  x1={500}
                  y1={250}
                  x2={x}
                  y2={430}
                  className={`agent-evidence-line tone-${candidate.tone} ${
                    selectedKey === candidate.key ? 'is-active' : ''
                  }`}
                />
              );
            })}
          </svg>

          {visibleSources.map((source, index) => (
            <button
              key={source.key}
              type="button"
              onClick={() => onSelect(source.key)}
              aria-pressed={selectedKey === source.key}
              className={`agent-evidence-node tone-source absolute w-[124px] -translate-x-1/2 -translate-y-1/2 ${
                selectedKey === source.key ? 'is-active' : ''
              }`}
              style={{
                left: `${positionX(index, visibleSources.length)}%`,
                top: `${SOURCE_Y}%`,
              }}
              title={source.label}
            >
              <span className="block truncate text-[11.5px] font-medium">{source.label}</span>
              <span className="agent-muted mt-0.5 block truncate text-[10px]">
                {source.sublabel || hostOf(source.url) || '网页来源'}
              </span>
            </button>
          ))}

          <button
            type="button"
            onClick={() => onSelect('center')}
            aria-pressed={selectedKey === 'center'}
            className={`agent-evidence-center absolute left-1/2 w-[190px] -translate-x-1/2 -translate-y-1/2 ${
              selectedKey === 'center' ? 'is-active' : ''
            }`}
            style={{ top: `${CENTER_Y}%` }}
          >
            <span className="agent-muted block text-[10px]">当前核对对象</span>
            <span className="mt-0.5 block truncate text-[13px] font-semibold">{targetLabel}</span>
            <span className="agent-muted mt-0.5 block truncate text-[10.5px]">{targetSub}</span>
          </button>

          {visibleCandidates.map((candidate, index) => (
            <button
              key={candidate.key}
              type="button"
              onClick={() => onSelect(candidate.key)}
              aria-pressed={selectedKey === candidate.key}
              className={`agent-evidence-node tone-${candidate.tone} absolute w-[124px] -translate-x-1/2 -translate-y-1/2 ${
                selectedKey === candidate.key ? 'is-active' : ''
              }`}
              style={{
                left: `${positionX(index, visibleCandidates.length)}%`,
                top: `${CANDIDATE_Y}%`,
              }}
              title={candidate.label}
            >
              <span className="block truncate text-[11.5px] font-medium">{candidate.label}</span>
              <span className="agent-muted mt-0.5 block truncate text-[10px]">
                {candidate.sublabel || toneLabel(candidate.tone)}
              </span>
            </button>
          ))}

          {!visibleSources.length && (
            <span className="agent-muted absolute left-1/2 top-[13%] -translate-x-1/2 text-[11.5px]">
              本批次未记录外部来源节点
            </span>
          )}
          {!visibleCandidates.length && (
            <span className="agent-muted absolute left-1/2 top-[87%] -translate-x-1/2 text-[11.5px]">
              本批次未产生候选字段对照
            </span>
          )}
        </div>
      </div>

      {(sources.length > MAX_VISIBLE || candidates.length > MAX_VISIBLE) && (
        <div className="space-y-1.5 text-[11px]">
          {sources.length > MAX_VISIBLE && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="agent-muted">其他来源：</span>
              {sources.slice(MAX_VISIBLE).map((source) => (
                <button
                  key={`extra-source-${source.key}`}
                  type="button"
                  onClick={() => onSelect(source.key)}
                  className="agent-chip"
                >
                  {source.label}
                </button>
              ))}
            </div>
          )}
          {candidates.length > MAX_VISIBLE && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="agent-muted">其他候选：</span>
              {candidates.slice(MAX_VISIBLE).map((candidate) => (
                <button
                  key={`extra-candidate-${candidate.key}`}
                  type="button"
                  onClick={() => onSelect(candidate.key)}
                  className="agent-chip"
                >
                  {candidate.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="agent-evidence-detail min-h-[112px] rounded-[5px] border p-3" aria-live="polite">
        {selectedKey === 'center' ? (
          <div className="space-y-1">
            <p className="text-[12.5px] font-semibold">{targetLabel}</p>
            <p className="agent-muted text-[12px] leading-relaxed">{targetDetail}</p>
          </div>
        ) : selected ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[12.5px] font-semibold">{selected.label}</p>
              <span className={`agent-tone-badge tone-${selected.tone}`}>
                {toneLabel(selected.tone)}
              </span>
              {selected.meta && <span className="agent-muted text-[11px]">{selected.meta}</span>}
            </div>
            {selected.reason && (
              <p className="agent-muted text-[12px] leading-relaxed">{selected.reason}</p>
            )}
            {selected.quote && (
              <blockquote className="agent-quote flex gap-2 rounded-[4px] p-2 text-[11.5px] leading-relaxed">
                <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                <span className="whitespace-pre-wrap break-words">{selected.quote}</span>
              </blockquote>
            )}
            {!selected.quote && selected.url && (
              <p className="agent-muted text-[11.5px]">该来源未保存逐字原文，请回到来源页核对。</p>
            )}
            {selected.url && (
              <a
                href={selected.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11.5px] font-medium underline underline-offset-2"
              >
                打开来源原文 · {hostOf(selected.url)}
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            )}
          </div>
        ) : (
          <p className="agent-muted text-[12px] leading-relaxed">
            点击顶部来源或底部候选，查看对应的真实原文、链接与差异说明。
          </p>
        )}
      </div>
    </div>
  );
};
