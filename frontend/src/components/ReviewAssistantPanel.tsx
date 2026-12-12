import { useEffect, useState } from 'react';
import { workbenchRepository } from '../services';
import type { AssistantInput, AssistantTurn } from '../types/v6';
import { V6_LABEL } from '../types/v6';

const templates: Array<{ label: string; input: AssistantInput }> = [
  { label: '百科精简体', input: { instruction: '精简并保留有证据事实', template: 'concise' } },
  { label: '冲突并列体', input: { instruction: '并列展示冲突版本', template: 'conflict_parallel' } },
  { label: '仅留 A/B 证据', input: { instruction: '仅保留 A/B 证据支持的陈述', template: 'ab_evidence_only' } },
];

const button = 'px-2.5 py-1 rounded-[4px] border border-[var(--border-hairline)] hover:bg-[var(--surface-hover)] disabled:opacity-45';

interface Props {
  runId?: string;
  fieldKey: string;
  readOnly: boolean;
  onApply: (statement: string) => void;
  onRecheck: (jobId: string) => Promise<void>;
}

export function ReviewAssistantPanel({ runId, fieldKey, readOnly, onApply, onRecheck }: Props) {
  const api = workbenchRepository.v6;
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [turns, setTurns] = useState<AssistantTurn[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !api || !runId || readOnly) return;
    let current = true;
    setLoading(true);
    api.listAssistantTurns(runId, fieldKey).then(
      (result) => { if (current) setTurns(result); },
      (err: Error) => { if (current) setError(err.message); },
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [open, api, runId, fieldKey, readOnly]);

  const disabled = readOnly || !api || !runId || loading || busy;
  async function send(input: AssistantInput) {
    if (!api || !runId || disabled) return;
    setError('');
    setBusy(true);
    try {
      const turn = await api.sendAssistantInstruction(runId, fieldKey, input);
      setTurns((previous) => [...previous, turn]);
      if (turn.job_id) await onRecheck(turn.job_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '处理审核指令失败。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details aria-label="对话式审核助手" className="mt-5 border-y border-[var(--border-hairline)] py-3 text-[13px]"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">对话式审核助手 <small className="font-normal text-[var(--ink-secondary)]">{V6_LABEL}</small></summary>
      <div className="pt-3 space-y-3">
        {readOnly && <p className="text-[var(--ink-secondary)]">当前为演示浏览 · 只读身份，请切换评审员账号以改稿或补检。</p>}
        {!api && <p className="text-[var(--ink-secondary)]">连接真实 API 后可使用审核助手。</p>}
        {api && !runId && <p className="text-[var(--ink-secondary)]">完成首次核验后可使用审核助手。</p>}
        <div className="flex flex-wrap gap-2">
          {templates.map(({ label, input }) => (
            <button key={label} type="button" className={button} disabled={disabled} onClick={() => void send(input)}>{label}</button>
          ))}
        </div>
        <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault();
          if (instruction.trim()) void send({ instruction: instruction.trim() });
        }}>
          <label className="block">
            <span className="block mb-1">自由审核指令</span>
            <textarea rows={2} maxLength={500} disabled={disabled} value={instruction}
              onChange={(e) => setInstruction(e.target.value)} placeholder="例如按事件时间整合，或对这条陈述补检"
              className="w-full p-2 border border-[var(--border-hairline)] rounded-[4px]" />
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={disabled || !instruction.trim()} className={button}>发送指令</button>
            <button type="button" disabled={disabled} className={button}
              onClick={() => void send({ instruction: '对当前陈述发起单条补检', action: 'recheck' })}>发起补检</button>
          </div>
        </form>
        {error && <p role="alert" className="text-[var(--status-conflict)]">{error}</p>}
        {(loading || busy) && <p role="status" className="text-[var(--ink-secondary)]">{loading ? '正在读取对话记录…' : '正在处理审核指令…'}</p>}
        {turns.length > 0 && <ol className="max-h-72 overflow-y-auto divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
          {turns.map((turn, index) => (
            <li key={turn.id} className="py-2.5 space-y-1.5">
              <p className="text-[var(--ink-secondary)]">{turn.reviewer} · {turn.request.instruction}</p>
              <p>{turn.reply}</p>
              {turn.suggested_statement && <blockquote className="break-words leading-relaxed">{turn.suggested_statement}</blockquote>}
              {turn.groundingCheck && <p className="text-[var(--ink-secondary)]">接地校验{turn.groundingCheck.passed ? '通过' : '未通过'}</p>}
              {turn.citations.length > 0 && <ul className="space-y-1">
                {turn.citations.map((item, citationIndex) => (
                  <li key={item.id}>
                    <a href={item.demoUrl} target="_blank" rel="noreferrer" className="underline" title={item.excerpt}>[{citationIndex + 1}] {item.sourceName}</a>
                    <span className="text-[var(--ink-secondary)]"> · {item.evidenceTier?.split('_')[0]} 级</span>
                  </li>
                ))}
              </ul>}
              {turn.job_id && <p className="break-all text-[var(--ink-secondary)]">补检任务 {turn.job_id}</p>}
              {index === turns.length - 1 && turn.groundingCheck?.passed && turn.suggested_statement && !readOnly && (
                <button type="button" className={button} disabled={busy}
                  onClick={() => { if (turn.suggested_statement) onApply(turn.suggested_statement); }}>填入候选编辑区</button>
              )}
            </li>
          ))}
        </ol>}
      </div>
    </details>
  );
}
