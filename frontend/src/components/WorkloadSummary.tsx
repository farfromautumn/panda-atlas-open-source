import type { WorkloadMetrics } from '../types/v6';
import { V6_LABEL } from '../types/v6';

function percentage(value: number | null) {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

export function WorkloadSummary({ metrics, showModelUsage }: { metrics: WorkloadMetrics; showModelUsage: boolean }) {
  const workload = metrics.reviewer_workload;
  const total = workload.completed_review_count + workload.pending_review_count;
  const cost = metrics.cost_mode === 'offline_fixture' ? '当前离线夹具模式 · ¥0.00'
    : metrics.estimated_cost_cny === null ? '成本未上报' : `估算成本 · ¥${metrics.estimated_cost_cny.toFixed(2)}`;
  return (
    <section aria-label={showModelUsage ? "工作量与成本" : "工作量"} className="py-3.5 border-y border-[var(--border-hairline)] space-y-3 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{showModelUsage ? '工作量与成本' : '工作量'} <small className="font-normal text-[var(--ink-secondary)]">{V6_LABEL}</small></h2>
        {showModelUsage && <span className="px-2 py-1 rounded-full border border-[var(--border-hairline)] font-mono-num">{cost}</span>}
      </div>
      <dl className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
        <div><dt>人工裁决完成率</dt><dd>{workload.completed_review_count} / {total} · {percentage(total ? workload.completed_review_count / total : null)}</dd></div>
        <div><dt>冲突解决进度</dt><dd>{workload.resolved_conflict_count} / {workload.conflict_count}</dd></div>
        <div><dt>抓取页面数</dt><dd>{metrics.pages_fetched}</dd></div>
        {showModelUsage && <>
          <div><dt>模型调用次数</dt><dd>{metrics.model_calls}</dd></div>
          <div><dt>模型 Tokens</dt><dd>{metrics.model_tokens ?? '未上报'}</dd></div>
        </>}
        <div><dt>平均耗时</dt><dd>{metrics.avg_duration_ms === null ? '未上报' : `${metrics.avg_duration_ms} ms`}</dd></div>
      </dl>
      <details>
        <summary className="cursor-pointer">按评审员查看工作量</summary>
        <p className="mt-2 text-[var(--ink-secondary)]">未分配待复核 {workload.unassigned_pending_count} 项</p>
        {workload.reviewers.length > 0 && (
          <table className="mt-2 w-full text-left">
            <thead><tr>{['评审员', '裁决次数', '待复核数', '冲突解决率'].map((label) => <th key={label} scope="col" className="py-1.5 font-medium">{label}</th>)}</tr></thead>
            <tbody className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
              {workload.reviewers.map((item) => (
                <tr key={item.reviewer}>
                  <th scope="row" className="text-left py-1.5 font-normal">{item.reviewer}</th>
                  <td>{item.decision_count}</td>
                  <td>{item.pending_review_count}</td>
                  <td>{percentage(item.conflict_resolution_rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </section>
  );
}
