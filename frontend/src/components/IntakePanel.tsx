import { useEffect, useState } from 'react';
import { apiRequest } from '../services/httpWorkbenchRepository';
import { useSessionStore } from '../services/sessionStore';
import { NavigateOptions, WorkbenchRoute } from '../types/verification';
import { AdminShell } from './admin/AdminShell';
import { WorkspaceStatusStrip } from './WorkspaceStatusStrip';

type Outcome = 'auto_applied' | 'unchanged' | 'review' | 'duplicate_document';
type Review = 'deferred' | 'rejected';

interface Decision {
  id: number;
  outcome: Exclude<Outcome, 'duplicate_document'>;
  reason: string;
  url: string;
  published_on: string | null;
  version: number | null;
  base_version: number | null;
  human_outcome: Review | null;
  human_actor: string | null;
  human_rationale: string | null;
  evidence: { name?: string; studbook?: string; event_date?: string; baseline?: string; new_place?: string; excerpt?: string };
}

interface IntakeState {
  source: string;
  decisions: Decision[];
}

const endpoint = '/api/v1/intake/demo';
const reasons: Record<string, string> = {
  verified_forward_relocation: '证据支持后续迁移',
  same_fact: '与现有事实相同',
  competing_same_date: '同一日期有不同迁入地',
  date_or_location_conflict: '日期或旧场馆与底库不一致',
  ambiguous_identity: '姓名和谱系号无法唯一匹配',
  unknown_entity: '发现未收录个体线索',
  baseline_missing: '缺少底库版本',
  evidence_or_date_insufficient: '证据或日期不足',
  scan_incomplete: '本轮有来源读取失败',
  supported_fact_not_extracted: '没有提取到受支持的事实',
};

const button = 'rounded border border-[var(--border-hairline)] px-3 py-1.5 text-sm disabled:opacity-50';

function IntakePanel() {
  const { auth, health, dataMode, datasetScope } = useSessionStore();
  const enabled = dataMode === 'api' && datasetScope === 'public_demo' && health?.intakeDemoEnabled;
  const canRun = auth.user?.role === 'admin' || auth.user?.role === 'reviewer';
  const [data, setData] = useState<IntakeState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<number, string>>({});

  useEffect(() => {
    if (!enabled || !canRun) return;
    let disposed = false;
    apiRequest<IntakeState>(endpoint)
      .then((result) => { if (!disposed) setData(result); })
      .catch((err: Error) => { if (!disposed) setError(err.message); });
    return () => { disposed = true; };
  }, [enabled, canRun]);

  const send = async (path: string, body?: string) => {
    setBusy(true);
    setError('');
    try {
      setData(await apiRequest<IntakeState>(endpoint + path, { method: 'POST', body }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  if (!enabled) {
    return (
      <div className="space-y-2 rounded-md border border-slate-200 bg-white p-4 text-[13px]">
        <p className="font-medium">采集异常审核暂未启用</p>
        <p className="text-slate-600">合成采集演练需要在演示环境中开启采集演示开关并切换至公开演示工作区。</p>
      </div>
    );
  }
  const decisions = data?.decisions.filter((decision) => decision.outcome === 'review') ?? [];

  return (
    <section aria-label="采集异常审核" className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">采集异常审核</h2>
        <p className="text-sm text-[var(--ink-secondary)]">合成公告与隔离测试库</p>
      </div>
      {!canRun && <p>请登录评审员或管理员账号查看和运行采集。</p>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {decisions.map((item) => (
        <article key={item.id} className="space-y-2 rounded border border-[var(--border-hairline)] p-4 text-sm">
          <h3 className="font-semibold">{item.evidence.name || '待识别个体'} · {reasons[item.reason] || item.reason}</h3>
          <p>库内现居地　{item.evidence.baseline || '待核对'}　建议现居地　{item.evidence.new_place || '未知'}</p>
          {item.version && <p>版本 {item.base_version} → {item.version}</p>}
          <p>事件日期　{item.evidence.event_date || '未知'}　发布日期　{item.published_on || '未知'}</p>
          {item.evidence.excerpt && <blockquote className="border-l pl-3">{item.evidence.excerpt}</blockquote>}
          <p className="break-all text-[var(--ink-secondary)]">来源　{item.url}</p>
          {item.human_outcome ? <p>{item.human_actor} · {item.human_outcome === 'deferred' ? '待考' : '退回'} · {item.human_rationale}</p>
            : <div className="flex flex-wrap items-center gap-2">
              <input aria-label={'审核理由 ' + item.id} maxLength={500} className={button} placeholder="填写审核理由"
                value={notes[item.id] ?? ''} onChange={(event) => setNotes({ ...notes, [item.id]: event.target.value })} />
              {(['deferred', 'rejected'] as const).map((action) => (
                <button key={action} className={button} disabled={busy || !notes[item.id]?.trim()}
                  onClick={() => void send('/decisions/' + item.id + '/review', JSON.stringify({
                    outcome: action, rationale: notes[item.id],
                  }))}>{action === 'deferred' ? '标记待考' : '退回，保留旧值'}</button>
              ))}
            </div>}
        </article>
      ))}
    </section>
  );
}

export function IntakeReviewPage({
  onNavigate,
}: {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}) {
  return (
    <AdminShell
      active="review"
      onNavigate={onNavigate}
      status={<WorkspaceStatusStrip onNavigate={onNavigate} />}
    >
      <div className="mx-auto max-w-[1040px] space-y-4">
        <button className={button} onClick={() => onNavigate('review')}>返回冲突审核</button>
        <IntakePanel />
      </div>
    </AdminShell>
  );
}
