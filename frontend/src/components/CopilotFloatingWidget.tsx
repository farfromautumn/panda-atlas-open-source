import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Maximize2,
  Minimize2,
  Minus,
  Send,
} from 'lucide-react';
import { copilotStore, useCopilotContext } from '../services/copilotStore';
import { ApiClientError } from '../services/httpWorkbenchRepository';
import { researchApi } from '../services/researchApi';
import { canWriteReviewActions, useSessionStore } from '../services/sessionStore';
import {
  CopilotChatResponse,
  CopilotCitation,
  CopilotHistoryTurn,
  CopilotSuggestedAction,
  NavigateOptions,
  WorkbenchRoute,
} from '../types/verification';

interface CopilotFloatingWidgetProps {
  activeRoute: WorkbenchRoute;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  response?: CopilotChatResponse;
  isError?: boolean;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  width: number;
  height: number;
  moved: boolean;
}

const VIEWPORT_MARGIN = 8;
const COMPACT_SIZE = { width: 340, height: 440 };
const EXPANDED_SIZE = { width: 400, height: 540 };

const CONFLICT_TYPE_LABELS: Record<string, string> = {
  baseline_conflict: '与现库资料冲突',
  multi_source_competing: '多来源候选竞争',
  redline_mandatory_review: '红线强制复核',
  identity_mismatch: '身份与谱系不一致',
};

const NODE_LABELS: Record<string, string> = {
  supervisor: '调度决策',
  query_db: '查询底库',
  retrieval_agent: '联网检索',
  review_agent: '证据研判',
  finalize: '汇总定论',
};

const TERMINATION_LABELS: Record<string, string> = {
  round_limit: '已达最大检索轮次，移交人工',
  ai_budget_exceeded: '已达费用预算上限，安全止损',
  mock_schema_fallback: '已回退确定性规则兜底',
};

const STOP_REASON_LABELS: Record<string, string> = {
  evidence_sufficient: '证据已足够',
  diminishing_returns: '新增证据递减',
  round_limit: '达到轮次上限',
  budget_exhausted: '预算用尽',
  step_limit: '达到工具步数上限',
};

const QUICK_PROMPTS: Array<{ label: string; message: string }> = [
  {
    label: '解释当前依据',
    message: '请解释当前档案或冲突卡的审核依据与证据来源，并引用真实出处。',
  },
  {
    label: '汇总最需优先审核项',
    message: '请汇总当前最需优先人工审核的冲突项，按优先级说明原因。',
  },
  {
    label: '查 904 底库关联档案',
    message: '请在 904 底库中查找与当前个体同名、同谱系号或相关的档案并列出对照。',
  },
  {
    label: '起草人工裁决理由',
    message: '请基于当前冲突的证据起草一段人工裁决理由草稿，供我核对后填入裁决框。',
  },
];

function friendlyError(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'ai_unconfigured') {
      return 'AI 服务尚未配置模型密钥，请管理员前往「系统设置 → AI 服务」完成配置后再试。';
    }
    if (err.code === 'ai_budget_exceeded') {
      return '本月 AI 费用预算已达上限，已安全止损且不影响既有数据；请调整预算后再试。';
    }
    if (err.code === 'research_conflict_already_resolved') {
      return '该冲突已被人工处理（409），无需再补检；请刷新冲突队列查看最新卡片。';
    }
    if (err.code === 'ai_invalid_agent_response') {
      return '模型返回了无法解析的结果，本次未写入任何数据；请重试或换个问法。';
    }
    if (err.code === 'research_recheck_role_required' || err.status === 403) {
      return '当前账号为只读，无法让 AI 继续核实；请使用管理员或审核员账号操作。';
    }
    if (err.status === 409) {
      return `请求冲突（409）：${err.message}`;
    }
    return err.message || fallback;
  }
  return err instanceof Error ? err.message : fallback;
}

function clampPosition(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
  const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
  return {
    x: Math.min(Math.max(x, VIEWPORT_MARGIN), maxX),
    y: Math.min(Math.max(y, VIEWPORT_MARGIN), maxY),
  };
}

let messageSeq = 0;

export const CopilotFloatingWidget: React.FC<CopilotFloatingWidgetProps> = ({
  activeRoute,
  onNavigate,
}) => {
  const session = useSessionStore();
  const context = useCopilotContext();
  const canWrite = canWriteReviewActions(session.auth.user);

  const [mode, setMode] = useState<'pill' | 'open'>('pill');
  const [expanded, setExpanded] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [rechecking, setRechecking] = useState(false);

  const nodeRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const fillTimerRef = useRef<number | null>(null);
  const handledOpenRef = useRef(0);

  const size = expanded ? EXPANDED_SIZE : COMPACT_SIZE;

  useEffect(() => {
    if (context.openSignal === 0 || context.openSignal === handledOpenRef.current) return;
    handledOpenRef.current = context.openSignal;
    setMode('open');
    if (context.pendingPrompt) {
      setInput(context.pendingPrompt);
      copilotStore.clearOpenPrompt();
    }
  }, [context.openSignal, context.pendingPrompt]);

  const contextLabel = useMemo(() => {
    if (context.pandaLabel) return context.pandaLabel;
    if (context.conflictLabel) return context.conflictLabel;
    if (activeRoute === 'review') return '冲突审核';
    if (activeRoute === 'archive') return '熊猫档案库';
    return '全库';
  }, [context.pandaLabel, context.conflictLabel, activeRoute]);

  useEffect(() => {
    const onResize = () => {
      setPosition((prev) => {
        if (!prev) return prev;
        const rect = nodeRef.current?.getBoundingClientRect();
        return clampPosition(
          prev.x,
          prev.y,
          rect?.width ?? size.width,
          rect?.height ?? size.height,
        );
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [size.width, size.height]);

  useEffect(() => {
    setPosition((prev) =>
      prev ? clampPosition(prev.x, prev.y, size.width, size.height) : prev,
    );
  }, [mode, size.width, size.height]);

  useEffect(() => {
    const node = messagesRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, sending, rechecking, mode]);

  useEffect(
    () => () => {
      if (fillTimerRef.current != null) window.clearTimeout(fillTimerRef.current);
    },
    [],
  );

  const appendMessage = (message: Omit<ChatMessage, 'id'>) => {
    messageSeq += 1;
    setMessages((prev) => [...prev, { ...message, id: messageSeq }]);
  };

  const onDragPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const rect = nodeRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onDragPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) <= 4) return;
    drag.moved = true;
    setPosition(clampPosition(drag.originX + dx, drag.originY + dy, drag.width, drag.height));
  };

  const onDragPointerUp = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already be released on cancel.
    }
    if (!drag.moved && mode === 'pill') {
      setMode('open');
    }
  };

  const sendMessage = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || sending) return;
    setInput('');
    appendMessage({ role: 'user', content: text });
    setSending(true);
    const history: CopilotHistoryTurn[] = messages
      .filter((message) => !message.isError)
      .slice(-10)
      .map((message) => ({ role: message.role, content: message.content }));
    try {
      const focusId = context.conflictId ?? context.pandaId ?? context.runId;
      const response = await researchApi.copilotChat({
        message: text,
        history,
        context: {
          route: activeRoute,
          run_id: context.runId,
          conflict_id: context.conflictId,
          panda_id: context.pandaId,
          focus_type: context.conflictId
            ? 'conflict'
            : context.pandaId
              ? 'panda'
              : context.runId
                ? 'agent_trace'
                : null,
          focus_id: focusId ?? null,
        },
      });
      if (response.workbench_sync) {
        copilotStore.notifyWorkbenchSync(response.workbench_sync);
      }
      appendMessage({ role: 'assistant', content: response.answer, response });
    } catch (err) {
      appendMessage({
        role: 'assistant',
        content: friendlyError(err, 'AI 审核助手暂时不可用，请稍后重试。'),
        isError: true,
      });
    } finally {
      setSending(false);
    }
  };

  const runRecheck = async (conflictId: string) => {
    if (rechecking || !canWrite) return;
    setRechecking(true);
    appendMessage({
      role: 'user',
      content: '让 AI 继续核实这条冲突',
    });
    try {
      const res = await researchApi.recheckResearchConflict(conflictId, {
        allow_web_search: true,
      });
      copilotStore.notifyConflictRechecked(res.card);
      const trace = res.recheck;
      const lines = [
        `AI 已完成核实：新增页面 ${trace.new_pages} 个、新增证据 ${trace.new_evidences} 条，消耗模型 tokens ${trace.model_tokens}。`,
      ];
      if (trace.nodes_visited.length > 0) {
        lines.push(
          `节点轨迹：${trace.nodes_visited.map((node) => NODE_LABELS[node] ?? node).join(' → ')}`,
        );
      }
      if (trace.search_queries.length > 0) {
        lines.push(`补充检索词：${trace.search_queries.join('；')}`);
      }
      if (trace.termination_reason) {
        lines.push(
          `止损说明：${TERMINATION_LABELS[trace.termination_reason] ?? trace.termination_reason}`,
        );
      }
      if (trace.stop_reason) {
        lines.push(`停止原因：${STOP_REASON_LABELS[trace.stop_reason] ?? trace.stop_reason}`);
      }
      if (res.pool_status) {
        lines.push(
          `本批补检池剩余 ${res.pool_status.remaining_pages} / ${res.pool_status.total_pages} 页。`,
        );
      }
      lines.push('冲突卡片已就地刷新，最终裁决仍由人工提交。');
      appendMessage({ role: 'assistant', content: lines.join('\n') });
    } catch (err) {
      appendMessage({
        role: 'assistant',
        content: friendlyError(err, 'AI 继续核实失败，请稍后重试。'),
        isError: true,
      });
    } finally {
      setRechecking(false);
    }
  };

  const handleSuggestedAction = (action: CopilotSuggestedAction) => {
    const isWriteAction =
      action.kind === 'recheck_conflict' || action.kind === 'fill_rationale';
    if (isWriteAction && (!canWrite || action.read_only)) return;
    if (action.kind === 'open_panda' && action.panda_id) {
      onNavigate('archive', { pandaId: action.panda_id });
      return;
    }
    if (action.kind === 'open_conflict' && action.conflict_id) {
      onNavigate('review', { conflictId: action.conflict_id });
      return;
    }
    if (action.kind === 'recheck_conflict' && action.conflict_id && canWrite) {
      void runRecheck(action.conflict_id);
      return;
    }
    if (action.kind === 'fill_rationale' && action.conflict_id && action.draft_rationale) {
      const conflictId = action.conflict_id;
      const draft = action.draft_rationale;
      const emit = () => copilotStore.requestFillRationale(conflictId, draft);
      if (activeRoute === 'review' && context.conflictId === conflictId) {
        emit();
      } else {
        onNavigate('review', { conflictId });
        if (fillTimerRef.current != null) window.clearTimeout(fillTimerRef.current);
        fillTimerRef.current = window.setTimeout(() => {
          fillTimerRef.current = null;
          emit();
        }, 600);
      }
      appendMessage({
        role: 'assistant',
        content: '已把草稿填入人工裁决理由框（不会自动提交），请核对后决定是否提交裁决。',
      });
    }
  };

  const handleCitationClick = (citation: CopilotCitation) => {
    if (citation.type === 'panda') {
      onNavigate('archive', { pandaId: citation.id });
    } else if (citation.type === 'conflict') {
      onNavigate('review', { conflictId: citation.id });
    } else if (citation.url) {
      window.open(citation.url, '_blank', 'noreferrer');
    }
  };

  const positionStyle: React.CSSProperties = position
    ? { left: position.x, top: position.y }
    : {};

  if (mode === 'pill') {
    return (
      <div
        ref={nodeRef}
        role="button"
        tabIndex={0}
        aria-label="展开 AI 审核助手悬浮窗（可拖动）"
        title={`AI 审核助手 · ${contextLabel}（可拖动）`}
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerUp}
        onPointerCancel={onDragPointerUp}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setMode('open');
          }
        }}
        style={positionStyle}
        className={
          'fixed z-40 flex max-w-[calc(100vw-24px)] items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-white pl-2.5 pr-3 shadow-[0_4px_16px_rgba(24,24,27,0.12)] cursor-grab active:cursor-grabbing select-none touch-none text-[12px] hover:bg-[var(--surface-hover)] transition-colors sm:h-9 sm:gap-2 sm:pl-3 sm:pr-3.5 sm:text-[12.5px] ' +
          (position ? 'h-8' : 'bottom-3 right-3 h-8 sm:bottom-4 sm:right-4')
        }
      >
        <span
          aria-hidden="true"
          className="w-2 h-2 rounded-full bg-[var(--status-update)] shrink-0"
        />
        <span className="font-medium text-[var(--ink-primary)] whitespace-nowrap">
          AI 审核助手
        </span>
        <span className="hidden max-w-[120px] truncate text-[11.5px] text-[var(--ink-secondary)] sm:inline">
          {contextLabel}
        </span>
      </div>
    );
  }

  return (
    <div
      ref={nodeRef}
      role="complementary"
      aria-label="AI 审核助手悬浮窗"
      style={{
        ...positionStyle,
        width: size.width,
        height: size.height,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: 'calc(100vh - 24px)',
      }}
      className={
        'fixed z-40 flex flex-col overflow-hidden rounded-[8px] border border-[var(--border-hairline)] bg-white shadow-[0_12px_36px_rgba(24,24,27,0.18)] text-[12.5px] ' +
        (position ? '' : 'bottom-3 right-3 sm:bottom-4 sm:right-4')
      }
    >
      {/* Drag handle header */}
      <div
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerUp}
        onPointerCancel={onDragPointerUp}
        className="h-10 px-3 flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)] cursor-grab active:cursor-grabbing select-none touch-none shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className="text-[var(--ink-secondary)] tracking-tighter">
            ⋮⋮
          </span>
          <span className="font-semibold text-[13px] text-[var(--ink-primary)] whitespace-nowrap">
            AI 审核助手
          </span>
          <span className="px-1.5 py-0.5 rounded-[3px] border border-[var(--border-hairline)] bg-white text-[10.5px] text-[var(--ink-secondary)] whitespace-nowrap">
            可拖动
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setExpanded((prev) => !prev)}
            title={expanded ? '切换为紧凑窗口' : '展开更大窗口'}
            aria-label={expanded ? '切换为紧凑窗口' : '展开更大窗口'}
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
          >
            {expanded ? (
              <Minimize2 className="w-3.5 h-3.5" strokeWidth={1.75} />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.75} />
            )}
          </button>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setPosition(null)}
            title="重置位置到右下角"
            aria-label="重置位置到右下角"
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
          >
            <Crosshair className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => setMode('pill')}
            title="最小化为悬浮小药丸"
            aria-label="最小化为悬浮小药丸"
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
          >
            <Minus className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Context bar */}
      <div className="px-3 py-2 border-b border-[var(--border-hairline)] space-y-0.5 shrink-0">
        <p className="text-[11.5px] text-[var(--ink-primary)] truncate">
          已自动感知：<span className="font-medium">{contextLabel}</span>
        </p>
        <p className="text-[10.5px] text-[var(--ink-secondary)]">
          仅分析建议，改库与裁决由人工点击
        </p>
      </div>

      {/* Messages */}
      <div ref={messagesRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 space-y-2.5">
        {messages.length === 0 && (
          <div className="p-3 border border-[var(--border-hairline)] rounded-[5px] bg-[var(--surface-subtle)] space-y-1 text-[12px] text-[var(--ink-secondary)] leading-relaxed">
            <p className="font-medium text-[var(--ink-primary)]">你好，我是只读研究助手。</p>
            <p>
              我可以解释审核依据、汇总优先审核项、检索 904 底库关联档案、起草裁决理由草稿；
              也可以自由输入任何业务问题。所有引用均已核对原文，改库与裁决始终由人工完成。
            </p>
          </div>
        )}
        {messages.map((message) => (
          <div
            key={message.id}
            className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`max-w-[92%] rounded-[6px] px-2.5 py-2 space-y-2 leading-relaxed ${
                message.role === 'user'
                  ? 'bg-[var(--surface-selected)] text-[var(--ink-primary)]'
                  : message.isError
                    ? 'border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--status-conflict)]'
                    : 'border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)]'
              }`}
            >
              <p className="whitespace-pre-wrap break-words">{message.content}</p>

              {message.response && message.response.citations.length > 0 && (
                <div className="space-y-1 pt-1 border-t border-[var(--border-hairline)]">
                  <p className="text-[10.5px] font-medium text-[var(--ink-secondary)]">
                    依据来源（已核对原文）
                  </p>
                  {message.response.citations.map((citation, idx) => {
                    const clickable =
                      citation.type === 'panda' ||
                      citation.type === 'conflict' ||
                      Boolean(citation.url);
                    return (
                      <div key={`${citation.type}-${citation.id}-${idx}`} className="text-[11.5px]">
                        <button
                          type="button"
                          disabled={!clickable}
                          onClick={() => handleCitationClick(citation)}
                          className={`text-left underline underline-offset-2 break-all ${
                            clickable
                              ? 'text-[var(--ink-primary)] hover:opacity-75'
                              : 'text-[var(--ink-secondary)] no-underline cursor-default'
                          }`}
                        >
                          [{citation.type === 'panda'
                            ? '档案'
                            : citation.type === 'conflict'
                              ? '冲突'
                              : citation.type === 'evidence'
                                ? '证据'
                                : '轨迹'}]{' '}
                          {citation.label}
                          {citation.type === 'evidence' && citation.url ? ' ↗' : ''}
                        </button>
                        {citation.quote && (
                          <blockquote className="mt-0.5 pl-2 border-l-2 border-[var(--border-hairline)] text-[11px] text-[var(--ink-secondary)] break-words">
                            「{citation.quote}」
                          </blockquote>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {message.response && message.response.priority_items.length > 0 && (
                <div className="space-y-1.5 pt-1 border-t border-[var(--border-hairline)]">
                  <p className="text-[10.5px] font-medium text-[var(--ink-secondary)]">
                    优先审核建议
                  </p>
                  {message.response.priority_items.map((item) => (
                    <button
                      key={item.conflict_id}
                      type="button"
                      onClick={() => onNavigate('review', { conflictId: item.conflict_id })}
                      className="w-full text-left p-2 rounded-[4px] border border-[var(--border-hairline)] bg-[var(--surface-subtle)] hover:bg-[var(--surface-hover)] space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[12px] truncate">
                          {item.panda_name || '未命名个体'}
                        </span>
                        <span
                          className={`text-[10.5px] font-medium shrink-0 ${
                            item.priority === 'high'
                              ? 'text-[var(--status-conflict)]'
                              : 'text-[var(--status-verify)]'
                          }`}
                        >
                          {item.priority === 'high' ? '高优先' : '中优先'}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--ink-secondary)]">
                        {CONFLICT_TYPE_LABELS[item.conflict_type] ?? item.conflict_type} ·{' '}
                        {item.reason}
                      </p>
                      <span className="text-[10.5px] text-[var(--ink-primary)] underline underline-offset-2">
                        跳转裁决 →
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {message.response && message.response.suggested_actions.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1 border-t border-[var(--border-hairline)]">
                  {message.response.suggested_actions.map((action, idx) => {
                    const isWriteAction =
                      action.kind === 'recheck_conflict' || action.kind === 'fill_rationale';
                    const writeBlocked = isWriteAction && (!canWrite || Boolean(action.read_only));
                    const disabled =
                      writeBlocked || (action.kind === 'recheck_conflict' && rechecking);
                    return (
                      <button
                        key={`${action.kind}-${idx}`}
                        type="button"
                        disabled={disabled}
                        title={writeBlocked ? '只读账号仅支持查看，写类建议需管理员或审核员账号' : undefined}
                        onClick={() => handleSuggestedAction(action)}
                        className="px-2 py-1 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[11.5px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
                      >
                        {action.label}
                        {writeBlocked ? '（只读）' : ''}
                      </button>
                    );
                  })}
                </div>
              )}

              {message.response && (
                <p className="text-[10.5px] text-[var(--ink-secondary)]">
                  {message.response.grounded
                    ? '引用全部可溯源'
                    : `已剔除 ${message.response.stripped_citations} 条无法溯源的引用`}
                  {' · '}tokens {message.response.model_tokens}
                  {message.response.stop_reason &&
                    ` · 停止原因：${STOP_REASON_LABELS[message.response.stop_reason] ?? message.response.stop_reason}`}
                  {message.response.tools_used.length > 0 &&
                    ` · 工具：${message.response.tools_used.join('、')}`}
                </p>
              )}
              {message.response?.workbench_sync && (
                <p className="text-[10.5px] text-[var(--status-update)]">
                  已将核对结果同步到主工作台
                  {message.response.workbench_sync.pool_status
                    ? ` · 补检池剩余 ${message.response.workbench_sync.pool_status.remaining_pages}/${message.response.workbench_sync.pool_status.total_pages} 页`
                    : ''}
                </p>
              )}
            </div>
          </div>
        ))}
        {(sending || rechecking) && (
          <p role="status" className="text-[11.5px] text-[var(--ink-secondary)]">
            {rechecking ? 'AI 正在继续核实…' : 'AI 正在阅读上下文并思考…'}
          </p>
        )}
      </div>

      {/* Controlled recheck */}
      {context.conflictId && canWrite && (
        <div className="px-3 pt-2 shrink-0">
          <button
            type="button"
            disabled={rechecking || sending}
            onClick={() => void runRecheck(context.conflictId!)}
            className="w-full h-8 rounded-[4px] border border-[var(--ink-primary)] bg-white text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {rechecking ? '正在继续核实…' : '让 AI 继续核实'}
          </button>
        </div>
      )}

      {/* Quick prompts */}
      <div className="px-3 pt-2 flex flex-wrap gap-1.5 shrink-0">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt.label}
            type="button"
            disabled={sending || rechecking}
            onClick={() => void sendMessage(prompt.message)}
            className="px-2 py-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {prompt.label}
          </button>
        ))}
      </div>

      {/* Free-form input */}
      <div className="p-3 shrink-0">
        <div className="flex items-end gap-1.5">
          <textarea
            rows={2}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void sendMessage(input);
              }
            }}
            placeholder="自由提问任何业务问题…（Enter 发送）"
            aria-label="向 AI 审核助手提问"
            className="flex-1 px-2.5 py-1.5 border border-[var(--border-hairline)] rounded-[4px] text-[12px] leading-relaxed resize-none focus:border-[var(--ink-primary)] focus:outline-none"
          />
          <button
            type="button"
            disabled={sending || rechecking || !input.trim()}
            onClick={() => void sendMessage(input)}
            title="发送"
            aria-label="发送消息"
            className="w-8 h-8 flex items-center justify-center rounded-[4px] bg-[var(--ink-primary)] text-white hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed shrink-0"
          >
            <Send className="w-3.5 h-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </div>
  );
};
