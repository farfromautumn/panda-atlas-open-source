import React from 'react';

export type AgentGraphNode = 'supervisor' | 'retrieval' | 'review' | 'finalize';

export interface AgentPlaybackStep {
  node: AgentGraphNode;
  title: string;
  detail: string;
}

export interface AgentToolLight {
  key: string;
  label: string;
  active: boolean;
}

interface AgentOrchestrationGraphProps {
  steps: AgentPlaybackStep[];
  currentIndex: number;
  tools: AgentToolLight[];
  onStepSelect: (index: number) => void;
}

type FlowEdge = 'dispatch' | 'evidence' | 'feedback' | 'gap';

const NODE_POSITIONS: Record<Exclude<AgentGraphNode, 'finalize'>, { x: number; y: number }> = {
  supervisor: { x: 10, y: 135 },
  retrieval: { x: 350, y: 30 },
  review: { x: 350, y: 240 },
};

const NODE_TEXT: Record<Exclude<AgentGraphNode, 'finalize'>, { title: string; sub: string }> = {
  supervisor: { title: '主控 Agent', sub: '规划 · 分配预算' },
  retrieval: { title: '检索 Agent', sub: '自主工作区 · 策略 / 检索 / 评估' },
  review: { title: '审核 Agent', sub: '消歧 · 冲突裁决' },
};

const EDGE_PATHS: Record<FlowEdge, { d: string; labelX: number; labelY: number; label: string }> = {
  dispatch: {
    d: 'M 160 165 C 235 150 275 88 340 62',
    labelX: 246,
    labelY: 103,
    label: '下发检索策略',
  },
  evidence: {
    d: 'M 425 90 L 425 232',
    labelX: 435,
    labelY: 168,
    label: '结构化证据与原文',
  },
  feedback: {
    d: 'M 350 55 C 275 58 215 108 167 138',
    labelX: 250,
    labelY: 72,
    label: '补证 / 早停反馈',
  },
  gap: {
    d: 'M 350 270 C 265 275 210 220 167 192',
    labelX: 248,
    labelY: 257,
    label: '缺口请求',
  },
};

function activeEdgeFor(steps: AgentPlaybackStep[], index: number): FlowEdge {
  const current = steps[index]?.node;
  const previous = steps[index - 1]?.node;
  if (current === 'retrieval') return 'dispatch';
  if (current === 'review') return 'evidence';
  if (current === 'supervisor') {
    if (previous === 'retrieval') return 'feedback';
    if (previous === 'review') return 'gap';
    return 'dispatch';
  }
  if (current === 'finalize') return previous === 'review' ? 'gap' : 'feedback';
  return 'dispatch';
}

function activeNodeFor(steps: AgentPlaybackStep[], index: number): AgentGraphNode | null {
  const node = steps[index]?.node;
  if (!node) return null;
  return node === 'finalize' ? 'supervisor' : node;
}

export const AgentOrchestrationGraph: React.FC<AgentOrchestrationGraphProps> = ({
  steps,
  currentIndex,
  tools,
  onStepSelect,
}) => {
  const activeEdge = activeEdgeFor(steps, currentIndex);
  const activeNode = activeNodeFor(steps, currentIndex);
  const currentStep = steps[currentIndex];

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-[13.5px] font-semibold">Agent 协作回放</h3>
          <p className="agent-muted mt-0.5 text-[11.5px]">
            节点与连线来自本次采集保存的 Agent 调度记录
          </p>
        </div>
        <span className="agent-chip text-[11.5px]">
          第 {Math.min(currentIndex + 1, steps.length)} / {steps.length} 步
        </span>
      </div>

      <div className="agent-orchestration-frame overflow-hidden rounded-[6px] border">
        <svg
          viewBox="0 0 510 330"
          role="img"
          aria-label="主控、检索与审核 Agent 的协作回放拓扑"
          className="block h-auto w-full"
        >
          <defs>
            <marker
              id="agent-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" className="agent-arrow-head" />
            </marker>
          </defs>

          {(Object.keys(EDGE_PATHS) as FlowEdge[]).map((edge) => {
            const spec = EDGE_PATHS[edge];
            const active = edge === activeEdge;
            return (
              <g key={edge}>
                <path
                  d={spec.d}
                  className={`agent-edge ${active ? 'is-active' : ''}`}
                  markerEnd="url(#agent-arrow)"
                />
                <text
                  x={spec.labelX}
                  y={spec.labelY}
                  textAnchor="middle"
                  className={`agent-edge-label ${active ? 'is-active' : ''}`}
                >
                  {spec.label}
                </text>
              </g>
            );
          })}

          {(Object.keys(NODE_POSITIONS) as Array<Exclude<AgentGraphNode, 'finalize'>>).map((key) => {
            const position = NODE_POSITIONS[key];
            const text = NODE_TEXT[key];
            const active = activeNode === key;
            return (
              <g key={key} transform={`translate(${position.x}, ${position.y})`}>
                <rect
                  width="150"
                  height="60"
                  rx="8"
                  className={`agent-svg-node ${active ? 'is-active' : ''}`}
                />
                <text x="75" y="26" textAnchor="middle" className="agent-svg-title">
                  {text.title}
                </text>
                <text x="75" y="44" textAnchor="middle" className="agent-svg-sub">
                  {text.sub}
                </text>
              </g>
            );
          })}

          <g transform="translate(10, 135)">
            <circle cx="150" cy="30" r="3" className={`agent-node-pulse ${activeNode === 'supervisor' ? 'is-active' : ''}`} />
          </g>
        </svg>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {tools.map((tool) => (
          <div
            key={tool.key}
            className={`agent-tool-light ${tool.active ? 'is-lit' : ''}`}
            title={tool.active ? `${tool.label} 已在本批次调用` : `${tool.label} 本批次未调用`}
          >
            <span className="agent-tool-dot" aria-hidden="true" />
            <span className="min-w-0 truncate">{tool.label}</span>
            <span className="agent-muted ml-auto shrink-0 text-[10.5px]">
              {tool.active ? '已调用' : '未触发'}
            </span>
          </div>
        ))}
      </div>

      <div className="space-y-1.5">
        <div className="agent-muted text-[11.5px]">点击任一步查看当时的调度动作</div>
        <div className="flex flex-wrap gap-1.5">
          {steps.map((step, index) => (
            <button
              key={`${step.node}-${index}`}
              type="button"
              aria-label={`查看第 ${index + 1} 步：${step.title}`}
              aria-pressed={index === currentIndex}
              onClick={() => onStepSelect(index)}
              className={`agent-step-chip ${index === currentIndex ? 'is-active' : ''}`}
            >
              {index + 1}
            </button>
          ))}
        </div>
      </div>

      <div className="agent-step-detail rounded-[5px] border p-3" aria-live="polite">
        <p className="text-[12.5px] font-semibold">
          第 {Math.min(currentIndex + 1, steps.length)} 步 · {currentStep?.title ?? '结束核验'}
        </p>
        <p className="agent-muted mt-1 text-[12px] leading-relaxed break-words">
          {currentStep?.detail ?? '本批次未保存更多调度明细。'}
        </p>
      </div>
    </div>
  );
};
