import { useEffect, useMemo, useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  ArrowRight,
  Code2,
  Database,
  FileSearch,
  Filter,
  Network,
  Play,
  Radar,
  RotateCcw,
  Send,
  ShieldCheck,
  Split,
  UserCheck,
} from 'lucide-react';

import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';
import { researchApi } from '../services/researchApi';
import type {
  OperationsSummary,
  ResearchAgentTrace,
  ResearchRunEvent,
  ResearchRunSummary,
} from '../types/research';
import type { NavigateOptions, WorkbenchRoute } from '../types/verification';

type NodeKey =
  | 'intake'
  | 'triage'
  | 'filtered'
  | 'direct'
  | 'supervisor'
  | 'retrieval'
  | 'review'
  | 'human'
  | 'memory'
  | 'pending';

type NodeFamily = 'program' | 'agent' | 'human';
type NetworkMode = 'real' | 'demo';

interface AgentCollabNetworkProps {
  operations: OperationsSummary | null;
  runs: ResearchRunSummary[];
  localConfirmedCount: number;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

interface ExperienceSummary {
  confirmed_count?: number;
  pending_count?: number;
  revoked_count?: number;
  total_recalls?: number;
  recent_recalls?: Array<{
    id: string;
    experience_id?: string;
    experience_title?: string | null;
    scope?: string | null;
    run_id?: string | null;
    case_id?: string | null;
    actor?: string | null;
    matched_reason?: string | null;
    created_at: string;
  }>;
}

/** Real trace payloads carry this flag beyond the base summary type. */
interface AppliedAwareTrace extends ResearchAgentTrace {
  experience_strategy_applied?: boolean;
}

interface NodeMeta {
  key: NodeKey;
  label: string;
  sub?: string;
  family: NodeFamily;
  x: number;
  y: number;
  r: number;
  icon: LucideIcon;
  role: string;
}

const CANVAS = { w: 1080, h: 700 };

const THEME: Record<
  NodeFamily,
  { stroke: string; soft: string; text: string; dot: string; legend: string }
> = {
  program: { stroke: '#2F4E8F', soft: '#EEF2FB', text: '#2F4E8F', dot: '#3B5FA8', legend: '程序处理' },
  agent: { stroke: '#1D6B52', soft: '#EAF6F1', text: '#14503D', dot: '#2C8A6A', legend: 'Agent 协作' },
  human: { stroke: '#B5761B', soft: '#FCF3E3', text: '#8A5A12', dot: '#D49A3A', legend: '人工反馈与学习' },
};

const NODE_LIST: NodeMeta[] = [
  {
    key: 'intake',
    label: '信息采集',
    family: 'program',
    x: 100,
    y: 310,
    r: 36,
    icon: FileSearch,
    role: '程序层负责官方站点巡检、关键词搜索与原文抓取，并完成指纹去重和初筛；能用规则判断的简单问题在这里直接处理。',
  },
  {
    key: 'triage',
    label: '智能分流',
    family: 'program',
    x: 292,
    y: 310,
    r: 38,
    icon: Split,
    role: '按固定规则和证据缺口把任务分流：无冲突的常规更新走程序直通，复杂或存疑的任务才下发给主控 Agent。',
  },
  {
    key: 'filtered',
    label: '截流降耗',
    sub: '无关过滤 · 去重 · 裁剪',
    family: 'program',
    x: 248,
    y: 556,
    r: 36,
    icon: Filter,
    role: '在进模型前截流噪音：URL/SHA-256 去重与无关页零 Token 拦截、底库无变化事实跳过主控 Agent，并对其余上下文做结构化瘦身裁剪。',
  },
  {
    key: 'direct',
    label: '程序处理',
    family: 'program',
    x: 575,
    y: 118,
    r: 38,
    icon: Code2,
    role: '指纹去重、904 底库比对与可信源/时效筛选全部由固定规则完成，无冲突候选直接进入待发布队列，不调用大模型。',
  },
  {
    key: 'pending',
    label: '待发布',
    family: 'program',
    x: 975,
    y: 290,
    r: 40,
    icon: Send,
    role: '所有候选最终都要人工批准后才进入小程序发布，系统不会自动上线，同步与回滚在历史记录中留痕。',
  },
  {
    key: 'supervisor',
    label: '主控 Agent',
    family: 'agent',
    x: 448,
    y: 398,
    r: 50,
    icon: Network,
    role: '中央控制塔：明确任务目标、证据缺口与全局检索预算，把任务下发给检索 Agent，并接收审核环节返回的缺口反馈。',
  },
  {
    key: 'retrieval',
    label: '检索 Agent',
    family: 'agent',
    x: 706,
    y: 372,
    r: 40,
    icon: Radar,
    role: '在预算边界内自主迭代：经验召回 → 策略规划 → 工具调用 → 证据评估 → 策略调整，直到证据充分或触发安全停止。',
  },
  {
    key: 'review',
    label: '审核 Agent',
    family: 'agent',
    x: 690,
    y: 556,
    r: 38,
    icon: ShieldCheck,
    role: '负责语义判断、身份消歧与冲突归纳；证据仍有缺口时，把反馈交回主控 Agent 或检索环节补充检索。',
  },
  {
    key: 'human',
    label: '人工审核',
    sub: 'Human-in-the-loop',
    family: 'human',
    x: 925,
    y: 500,
    r: 36,
    icon: UserCheck,
    role: '所有候选与冲突由工作人员最终确认；疑难任务在这里人工纠错，纠正后的经验经人工确认才允许入库。',
  },
  {
    key: 'memory',
    label: '经验记忆库',
    family: 'human',
    x: 952,
    y: 638,
    r: 34,
    icon: Database,
    role: '沉淀人工确认的审核经验，下次任务按需召回指导检索与复核；召回不等于学习收益，效果仍需后续任务对照验证。',
  },
];

const NODE_MAP = Object.fromEntries(NODE_LIST.map((node) => [node.key, node])) as Record<
  NodeKey,
  NodeMeta
>;

const LOOP_PATH = 'M 706 372 m -70 0 a 70 70 0 1 1 140 0 a 70 70 0 1 1 -140 0';

type EdgeFlag =
  | 'intakeTriage'
  | 'triageFiltered'
  | 'triageDirect'
  | 'directPending'
  | 'triageSupervisor'
  | 'supervisorRetrieval'
  | 'retrievalReview'
  | 'reviewPending'
  | 'reviewSupervisor'
  | 'reviewRetrieval'
  | 'reviewHuman'
  | 'humanPending'
  | 'humanMemory'
  | 'memoryRetrieval'
  | 'retrievalLoop';

interface EdgeDef {
  id: string;
  d: string;
  family: NodeFamily;
  flag: EdgeFlag;
  dashed?: boolean;
  label?: string;
  lx?: number;
  ly?: number;
  anchor?: 'start' | 'middle' | 'end';
}

const EDGE_LIST: EdgeDef[] = [
  {
    id: 'intake-triage',
    d: 'M 136 310 L 254 310',
    family: 'program',
    flag: 'intakeTriage',
  },
  {
    id: 'triage-filtered',
    d: 'M 284 348 C 272 414 260 464 252 518',
    family: 'program',
    flag: 'triageFiltered',
    label: '过滤无关与冗余 · 省 Token',
    lx: 244,
    ly: 432,
    anchor: 'end',
  },
  {
    id: 'triage-direct',
    d: 'M 306 280 C 360 200 460 150 537 130',
    family: 'program',
    flag: 'triageDirect',
    label: '无冲突 · 规则直通',
    lx: 392,
    ly: 168,
  },
  {
    id: 'direct-pending',
    d: 'M 612 132 C 760 170 880 215 938 272',
    family: 'program',
    flag: 'directPending',
  },
  {
    id: 'triage-supervisor',
    d: 'M 292 344 C 340 356 372 366 405 373',
    family: 'agent',
    flag: 'triageSupervisor',
    label: '复杂任务 · 下发',
    lx: 334,
    ly: 330,
    anchor: 'start',
  },
  {
    id: 'supervisor-retrieval',
    d: 'M 498 392 C 552 386 610 380 666 375',
    family: 'agent',
    flag: 'supervisorRetrieval',
    label: '下发检索',
    lx: 578,
    ly: 362,
  },
  {
    id: 'retrieval-review',
    d: 'M 704 414 C 702 452 698 486 694 518',
    family: 'agent',
    flag: 'retrievalReview',
    label: '证据 · 冲突',
    lx: 714,
    ly: 468,
    anchor: 'start',
  },
  {
    id: 'review-pending',
    d: 'M 702 520 C 748 424 820 330 936 300',
    family: 'agent',
    flag: 'reviewPending',
    label: '证据充分 · 待发布',
    lx: 806,
    ly: 378,
    anchor: 'start',
  },
  {
    id: 'review-supervisor',
    d: 'M 658 536 C 560 512 502 476 484 438',
    family: 'agent',
    flag: 'reviewSupervisor',
    dashed: true,
    label: '反馈 · 补充检索',
    lx: 548,
    ly: 500,
  },
  {
    id: 'review-retrieval',
    d: 'M 726 536 C 806 502 814 444 746 408',
    family: 'agent',
    flag: 'reviewRetrieval',
    dashed: true,
    label: '缺口 · 再检索',
    lx: 806,
    ly: 470,
    anchor: 'start',
  },
  {
    id: 'review-human',
    d: 'M 728 548 C 800 524 856 510 889 503',
    family: 'human',
    flag: 'reviewHuman',
    label: '疑难任务',
    lx: 806,
    ly: 512,
  },
  {
    id: 'human-pending',
    d: 'M 928 464 C 940 420 950 375 964 334',
    family: 'human',
    flag: 'humanPending',
    label: '人工纠错 · 待发布',
    lx: 930,
    ly: 398,
    anchor: 'end',
  },
  {
    id: 'human-memory',
    d: 'M 925 536 C 930 562 938 584 946 606',
    family: 'human',
    flag: 'humanMemory',
    label: '提炼 · 确认 · 入库',
    lx: 875,
    ly: 596,
    anchor: 'end',
  },
  {
    id: 'memory-retrieval',
    d: 'M 978 616 C 1052 590 1054 440 748 386',
    family: 'human',
    flag: 'memoryRetrieval',
    dashed: true,
    label: '召回 · 调整 · 验证',
    lx: 1034,
    ly: 470,
    anchor: 'end',
  },
  {
    id: 'retrieval-loop',
    d: LOOP_PATH,
    family: 'agent',
    flag: 'retrievalLoop',
    dashed: true,
    label: '自主迭代',
    lx: 706,
    ly: 292,
  },
];

const ACTOR_LABELS: Record<string, string> = {
  system: '系统',
  crawler: '采集器',
  screener: '初筛',
  supervisor: '主控 Agent',
  retrieval_agent: '检索 Agent',
  review_agent: '审核 Agent',
};

const NODE_EVENT_ACTORS: Record<NodeKey, string[]> = {
  intake: ['crawler'],
  triage: ['screener'],
  filtered: ['screener', 'system'],
  direct: ['system', 'screener'],
  supervisor: ['supervisor'],
  retrieval: ['retrieval_agent'],
  review: ['review_agent'],
  human: ['review_agent', 'system'],
  memory: ['retrieval_agent'],
  pending: ['system', 'review_agent'],
};

const NODE_TOOL_GROUPS: Partial<Record<NodeKey, Array<{ label: string; aliases: string[] }>>> = {
  supervisor: [{ label: '主台简报同步', aliases: ['suggest_card_sync', 'fill_rationale'] }],
  retrieval: [
    { label: '机构档案库检索', aliases: ['query_library', 'query_db'] },
    { label: '全网 / 关注站抓取', aliases: ['retrieve_web', 'retrieve'] },
  ],
  review: [{ label: '原文证据校验', aliases: ['verify_quote_grounding', 'verify_quote'] }],
};

const ACTION_LABELS: Record<NodeKey, { label: string; route?: WorkbenchRoute; hash?: string; scrollTo?: string }> = {
  intake: { label: '查看来源与证据构成', scrollTo: 'source-composition' },
  triage: { label: '查看采集实时日志', hash: '#/admin/collect' },
  filtered: { label: '查看采集实时日志', hash: '#/admin/collect' },
  direct: { label: '去待发布队列', route: 'export' },
  supervisor: { label: '查看采集实时日志', hash: '#/admin/collect' },
  retrieval: { label: '查看采集实时日志', hash: '#/admin/collect' },
  review: { label: '查看采集实时日志', hash: '#/admin/collect' },
  human: { label: '去审核与裁决', route: 'review' },
  memory: { label: '管理审核经验', hash: '#/settings?tab=experiences' },
  pending: { label: '去发布队列', route: 'export' },
};

const LOOP_STEPS = ['经验召回', '策略规划', '工具调用', '证据评估', '策略调整'];

type StatItem = { label: string; value: string; hint?: string };

function formatStamp(iso: string | null | undefined): string {
  if (!iso) return '未记录时间';
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return '未记录时间';
  return value.toLocaleString('zh-CN', { hour12: false });
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return '';
  return value.toLocaleTimeString('zh-CN', { hour12: false });
}

function countAliases(counts: Record<string, number>, aliases: string[]): number {
  return aliases.reduce((total, alias) => total + (counts[alias] ?? 0), 0);
}

function hasExperienceStrategyApplied(trace: AppliedAwareTrace): boolean {
  if (trace.experience_strategy_applied) return true;
  return (trace.retrieval_strategy_history ?? []).some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const record = entry as Record<string, unknown>;
    return record.label === 'experience_guided' || record.tier === 'experience';
  });
}

export function AgentCollabNetwork({
  operations,
  runs,
  localConfirmedCount,
  onNavigate,
}: AgentCollabNetworkProps) {
  const [mode, setMode] = useState<NetworkMode>('real');
  const [selected, setSelected] = useState<NodeKey | null>(null);
  const [logEvents, setLogEvents] = useState<ResearchRunEvent[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState('');
  const logCache = useRef<Map<string, ResearchRunEvent[]>>(new Map());

  const isDemo = mode === 'demo';

  const experienceSummary = useMemo(() => {
    const summary = (operations as unknown as { experience_summary?: ExperienceSummary | null } | null)
      ?.experience_summary;
    return summary ?? null;
  }, [operations]);

  const backendConfirmedCount = experienceSummary?.confirmed_count ?? 0;
  const pendingExperienceCount = experienceSummary?.pending_count ?? 0;
  const totalRecallCount = experienceSummary?.total_recalls ?? 0;
  const confirmedExperienceCount = backendConfirmedCount + localConfirmedCount;

  const aggregates = useMemo(() => {
    let cases = 0;
    let dbQueries = 0;
    let webBatches = 0;
    let pivots = 0;
    let recalledCases = 0;
    let appliedCases = 0;
    const recalledIds = new Set<string>();
    const toolCounts: Record<string, number> = {};

    runs.forEach((run) => {
      (run.agent_trace?.cases ?? []).forEach((rawCase) => {
        const trace = rawCase as AppliedAwareTrace;
        cases += 1;
        dbQueries += trace.db_queries_used ?? 0;
        pivots += trace.pivot_count ?? 0;
        if ((trace.retrieved_urls ?? []).length > 0 || (trace.tools_called ?? []).includes('retrieve_web')) {
          webBatches += 1;
        }
        (trace.tools_called ?? []).forEach((tool) => {
          toolCounts[tool] = (toolCounts[tool] ?? 0) + 1;
        });
        const recalled = trace.recalled_experience_ids ?? [];
        if (recalled.length > 0) {
          recalledCases += 1;
          recalled.forEach((id) => recalledIds.add(id));
        }
        if (hasExperienceStrategyApplied(trace)) {
          appliedCases += 1;
        }
      });
    });

    return { cases, dbQueries, webBatches, pivots, recalledCases, appliedCases, recalledIds, toolCounts };
  }, [runs]);

  const comparison =
    operations?.ab_benchmark?.status === 'ready' ? operations.ab_benchmark.comparison : null;

  const traceRuns = operations?.node_stats.trace_runs ?? 0;
  const discoverVisits = operations?.node_stats.discover.visits ?? 0;
  const filteredStat = operations?.node_stats.filtered;
  const filteredVisits = filteredStat?.visits ?? 0;
  const dedupeSkipped = filteredStat?.dedupe_skipped ?? 0;
  const irrelevantSkipped = filteredStat?.irrelevant_skipped ?? 0;
  const unchangedSkipped = filteredStat?.unchanged_skipped ?? 0;
  const directRulesCount = filteredStat?.direct_rules ?? 0;
  const prunedPagesCount = dedupeSkipped + irrelevantSkipped;
  const supervisorVisits = operations?.node_stats.supervisor.visits ?? 0;
  const retrieverVisits = operations?.node_stats.retriever.visits ?? 0;
  const reviewerVisits = operations?.node_stats.reviewer.visits ?? 0;
  const pendingConflicts = operations?.kpis.pending_conflicts ?? 0;
  const pendingPublish = operations?.kpis.pending_publish ?? 0;
  const queuePending = operations?.publish_loop.counts.pending ?? 0;
  const approvedCount = operations?.publish_loop.counts.approved ?? 0;
  const totalRuns = operations?.kpis.runs ?? 0;

  const live: Record<NodeKey, boolean> = {
    intake: discoverVisits > 0,
    triage: totalRuns > 0,
    filtered: filteredVisits > 0 || totalRuns > 0,
    direct: pendingPublish > 0 || Boolean(comparison),
    supervisor: supervisorVisits > 0,
    retrieval: retrieverVisits > 0,
    review: reviewerVisits > 0,
    human: pendingConflicts + pendingPublish > 0,
    memory: confirmedExperienceCount > 0 || totalRecallCount > 0,
    pending: queuePending > 0 || pendingPublish > 0,
  };

  const hasRealData =
    traceRuns > 0 || totalRuns > 0 || totalRecallCount > 0 || confirmedExperienceCount > 0;

  const edgeFlags: Record<EdgeFlag, boolean> = {
    intakeTriage: live.intake,
    triageFiltered: live.filtered,
    triageDirect: live.direct,
    directPending: live.direct && live.pending,
    triageSupervisor: live.supervisor,
    supervisorRetrieval: live.retrieval,
    retrievalReview: live.review,
    reviewPending: live.review && live.pending,
    reviewSupervisor: live.review && live.supervisor,
    reviewRetrieval: aggregates.pivots > 0,
    reviewHuman: live.review || live.human,
    humanPending: live.human && live.pending,
    humanMemory: live.memory,
    memoryRetrieval: totalRecallCount > 0,
    retrievalLoop: live.retrieval,
  };

  const badges: Record<NodeKey, string> = {
    intake: `${discoverVisits} 页`,
    triage: `${totalRuns} 次`,
    filtered: `省流 ${filteredVisits} 项`,
    direct: `${pendingPublish} 待发`,
    supervisor: `${supervisorVisits} 次`,
    retrieval: `${retrieverVisits} 次`,
    review: `${reviewerVisits} 次`,
    human: `${pendingConflicts + pendingPublish} 待办`,
    memory: `${confirmedExperienceCount} 条`,
    pending: `${queuePending} 条`,
  };

  const selectedRun = useMemo(() => {
    if (!selected || runs.length === 0) return null;
    if (selected === 'supervisor' || selected === 'retrieval' || selected === 'review') {
      return runs.find((run) => (run.agent_trace?.cases?.length ?? 0) > 0) ?? runs[0];
    }
    if (selected === 'memory') {
      return (
        runs.find((run) =>
          (run.agent_trace?.cases ?? []).some(
            (trace) => (trace.recalled_experience_ids?.length ?? 0) > 0,
          ),
        ) ?? runs[0]
      );
    }
    return runs[0];
  }, [runs, selected]);

  useEffect(() => {
    if (!selected || !selectedRun) {
      setLogEvents([]);
      setLogError('');
      setLogLoading(false);
      return undefined;
    }
    const cached = logCache.current.get(selectedRun.id);
    if (cached) {
      setLogEvents(cached);
      setLogError('');
      setLogLoading(false);
      return undefined;
    }
    let active = true;
    setLogLoading(true);
    setLogError('');
    setLogEvents([]);
    researchApi
      .getResearchRunDetail(selectedRun.id)
      .then(
        (detail) => {
          if (!active) return;
          const events = detail.events ?? [];
          logCache.current.set(selectedRun.id, events);
          setLogEvents(events);
        },
        (error: Error) => {
          if (active) setLogError(error.message || '运行日志暂时不可用。');
        },
      )
      .finally(() => {
        if (active) setLogLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selected, selectedRun]);

  const selectedMeta = selected ? NODE_MAP[selected] : null;
  const selectedTheme = selectedMeta ? THEME[selectedMeta.family] : null;

  const logSnippet = useMemo(() => {
    if (!selected) return [];
    const actors = NODE_EVENT_ACTORS[selected];
    return logEvents
      .filter((event) => actors.includes(event.actor))
      .slice(-6)
      .reverse();
  }, [logEvents, selected]);

  const toolChips = useMemo(() => {
    if (!selected) return [] as Array<{ label: string; count: number }>;
    return (NODE_TOOL_GROUPS[selected] ?? [])
      .map((group) => ({
        label: group.label,
        count: countAliases(aggregates.toolCounts, group.aliases),
      }))
      .filter((chip) => chip.count > 0);
  }, [aggregates.toolCounts, selected]);

  const nodeStats = useMemo<StatItem[]>(() => {
    if (!selected) return [];
    switch (selected) {
      case 'intake':
        return [
          { label: '发现网页', value: `${discoverVisits} 页` },
          { label: '已核验网页', value: `${operations?.kpis.verified_pages ?? 0} 页` },
          { label: '已提取事实', value: `${operations?.kpis.facts ?? 0} 条` },
          {
            label: '最近一次采集',
            value: operations?.latest_run ? formatStamp(operations.latest_run.created_at) : '暂无记录',
          },
        ];
      case 'triage':
        return [
          { label: '任务运行', value: `${totalRuns} 次` },
          { label: '拦截无关与重复', value: `${prunedPagesCount} 页`, hint: `去重缓存 ${dedupeSkipped} + 无关 ${irrelevantSkipped}` },
          { label: '无变化跳过主控', value: `${unchangedSkipped} 条`, hint: '匹配 904 底库，0 主控 Token' },
          { label: '下发复杂任务', value: `${supervisorVisits} 次`, hint: `规则直通 ${directRulesCount} 条` },
        ];
      case 'filtered':
        return [
          { label: '累计过滤截流', value: `${filteredVisits} 项`, hint: '进大模型前被挡掉的页面与冗余事实' },
          { label: '重复缓存跳过', value: `${dedupeSkipped} 页`, hint: 'URL 与正文 SHA-256 指纹去重（0 Token）' },
          { label: '无关页面拦截', value: `${irrelevantSkipped} 页`, hint: '正文无熊猫/目标实体词，抽取前直接跳过' },
          { label: '无变化跳过主控', value: `${unchangedSkipped} 条`, hint: '与底库完全一致，不进入主控 Agent' },
          { label: '规则直通发布', value: `${directRulesCount} 条`, hint: '高确定性事实直接走程序处理' },
          {
            label: 'Prompt 瘦身减负',
            value:
              comparison?.token_savings_percent != null
                ? `-${comparison.token_savings_percent.toFixed(1)}%`
                : '字段结构化裁剪',
            hint: '主控/审核上下文单页<=1200字、长摘要<=300字',
          },
        ];
      case 'direct':
        return [
          { label: '无冲突待发布', value: `${pendingPublish} 条` },
          { label: '待确认发布', value: `${queuePending} 条` },
          {
            label: '调用节省',
            value:
              comparison?.call_savings_percent != null
                ? `-${comparison.call_savings_percent.toFixed(1)}%`
                : '等待基准',
          },
          {
            label: '费用节省',
            value:
              comparison?.cost_savings_percent != null
                ? `-${comparison.cost_savings_percent.toFixed(1)}%`
                : '等待基准',
          },
        ];
      case 'supervisor':
        return [
          { label: '主控出现', value: `${supervisorVisits} 次` },
          { label: '涉及运行', value: `${operations?.node_stats.supervisor.runs ?? 0} 次` },
          { label: '下发检索', value: `${retrieverVisits} 次` },
          { label: '有完整轨迹', value: `${traceRuns} 次` },
        ];
      case 'retrieval':
        return [
          { label: '检索出现', value: `${retrieverVisits} 次` },
          { label: '档案库检索', value: `${aggregates.dbQueries} 次` },
          { label: '网页抓取记录', value: `${aggregates.webBatches} 次` },
          { label: '策略切换', value: `${aggregates.pivots} 次` },
          { label: '经验召回（recalled）', value: `${totalRecallCount} 次`, hint: '经验库全量召回埋点' },
          { label: '策略应用（applied）', value: `${aggregates.appliedCases} 次`, hint: '最近运行 trace 中的应用案例' },
          { label: '效果验证（verified）', value: '未单独追踪', hint: '需后续任务对照，不把召回折算成收益' },
        ];
      case 'review':
        return [
          { label: '审核出现', value: `${reviewerVisits} 次` },
          { label: '涉及运行', value: `${operations?.node_stats.reviewer.runs ?? 0} 次` },
          { label: '待人工裁决', value: `${pendingConflicts} 条` },
          { label: '原文证据校验', value: `${countAliases(aggregates.toolCounts, ['verify_quote_grounding', 'verify_quote'])} 次` },
        ];
      case 'human':
        return [
          { label: '待人工裁决', value: `${pendingConflicts} 条` },
          { label: '待发布确认', value: `${queuePending} 条` },
          { label: '待确认经验', value: `${pendingExperienceCount} 条` },
          { label: '已确认经验', value: `${confirmedExperienceCount} 条` },
        ];
      case 'memory':
        return [
          { label: '已确认经验', value: `${confirmedExperienceCount} 条`, hint: `后端 ${backendConfirmedCount} · 本地 ${localConfirmedCount}` },
          { label: '待确认经验', value: `${pendingExperienceCount} 条` },
          { label: '经验召回（recalled）', value: `${totalRecallCount} 次`, hint: '经验库全量召回埋点' },
          { label: '策略应用（applied）', value: `${aggregates.appliedCases} 次`, hint: '最近运行 trace 中的应用案例' },
          { label: '效果验证（verified）', value: '未单独追踪', hint: '召回与应用均不等于学习收益' },
          { label: '涉及经验条目', value: `${aggregates.recalledIds.size} 条`, hint: '最近运行召回命中的去重经验数' },
          { label: '最近运行召回案例', value: `${aggregates.recalledCases} / ${aggregates.cases}`, hint: '仅在已加载的最近运行中统计' },
        ];
      case 'pending':
        return [
          { label: '待发布', value: `${queuePending} 条` },
          { label: '已批准', value: `${approvedCount} 条` },
          { label: '发布闭环总数', value: `${operations?.publish_loop.total ?? 0} 条` },
          { label: '人工待裁决', value: `${pendingConflicts} 条` },
        ];
      default:
        return [];
    }
  }, [
    approvedCount,
    aggregates.appliedCases,
    aggregates.cases,
    aggregates.dbQueries,
    aggregates.pivots,
    aggregates.recalledCases,
    aggregates.recalledIds,
    aggregates.toolCounts,
    aggregates.webBatches,
    backendConfirmedCount,
    comparison,
    confirmedExperienceCount,
    dedupeSkipped,
    directRulesCount,
    discoverVisits,
    filteredVisits,
    irrelevantSkipped,
    localConfirmedCount,
    operations,
    pendingConflicts,
    pendingExperienceCount,
    pendingPublish,
    prunedPagesCount,
    queuePending,
    retrieverVisits,
    reviewerVisits,
    selected,
    supervisorVisits,
    totalRecallCount,
    totalRuns,
    traceRuns,
    unchangedSkipped,
  ]);

  const handleAction = (key: NodeKey) => {
    const action = ACTION_LABELS[key];
    if (action.route) {
      onNavigate(action.route);
    } else if (action.hash) {
      window.location.hash = action.hash;
    } else if (action.scrollTo) {
      document
        .getElementById(action.scrollTo)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const renderNode = (meta: NodeMeta) => {
    const theme = THEME[meta.family];
    const active = isDemo || live[meta.key];
    const isHub = meta.key === 'supervisor';
    const Icon = meta.icon;
    return (
      <g
        key={meta.key}
        role="button"
        tabIndex={0}
        aria-label={`${meta.label}：点击查看真实统计与执行日志`}
        aria-pressed={selected === meta.key}
        className="acn-node"
        onClick={() => setSelected(meta.key)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setSelected(meta.key);
          }
        }}
      >
        <circle className="acn-hit" cx={meta.x} cy={meta.y} r={meta.r + 12} />
        {active && (
          <circle
            cx={meta.x}
            cy={meta.y}
            r={meta.r + 8}
            fill="none"
            stroke={theme.stroke}
            strokeWidth={1.2}
            opacity={0.28}
            className="acn-pulse"
          />
        )}
        {isHub && (
          <>
            <circle
              cx={meta.x}
              cy={meta.y}
              r={meta.r + 12}
              fill="none"
              stroke={theme.stroke}
              strokeWidth={1}
              opacity={active ? 0.3 : 0.15}
            />
            <circle
              cx={meta.x}
              cy={meta.y}
              r={meta.r - 6}
              fill="none"
              stroke={theme.stroke}
              strokeWidth={1}
              strokeDasharray="2 5"
              opacity={active ? 0.55 : 0.3}
              className="acn-ring-spin"
            />
          </>
        )}
        <circle
          className="acn-node-disc"
          cx={meta.x}
          cy={meta.y}
          r={meta.r}
          fill={isHub ? '#F7FBF9' : '#FFFFFF'}
          stroke={theme.stroke}
          strokeWidth={1.6}
        />
        <Icon
          x={meta.x - (isHub ? 11 : 9)}
          y={meta.y - (isHub ? 11 : 9)}
          width={isHub ? 22 : 18}
          height={isHub ? 22 : 18}
          strokeWidth={1.9}
          color={theme.stroke}
          aria-hidden="true"
        />
        <text
          x={meta.x}
          y={meta.y + meta.r + (meta.sub ? 17 : 19)}
          textAnchor="middle"
          className="acn-node-name"
          fill="#181A1D"
        >
          {meta.label}
        </text>
        {meta.sub && (
          <text
            x={meta.x}
            y={meta.y + meta.r + 31}
            textAnchor="middle"
            className="acn-node-sub"
            fill="#8A909B"
          >
            {meta.sub}
          </text>
        )}
        {mode === 'real' && active && (
          <text
            x={
              meta.key === 'human' || meta.key === 'filtered'
                ? meta.x - 46
                : meta.x
            }
            y={
              meta.key === 'retrieval'
                ? meta.y - 84
                : meta.key === 'supervisor'
                  ? meta.y - meta.r - 20
                  : meta.y - meta.r - 10
            }
            textAnchor="middle"
            className="acn-node-badge"
            fill={theme.text}
          >
            {badges[meta.key]}
          </text>
        )}
      </g>
    );
  };

  const statusText = isDemo
    ? '架构演示 · 模拟数据流（非实时任务）'
    : operations === null
      ? '真实运行数据驱动 · 正在读取运行记录'
      : hasRealData
        ? '真实运行数据驱动'
        : '真实运行数据驱动 · 当前空闲稳态';

  return (
    <>
      <style>{`
        .acn-surface { font-family: inherit; }
        .acn-node { cursor: pointer; outline: none; }
        .acn-node-disc { transition: stroke-width .18s ease, filter .18s ease; }
        .acn-node:hover .acn-node-disc { stroke-width: 2.5; filter: drop-shadow(0 6px 14px rgba(24, 32, 48, .13)); }
        .acn-node:focus .acn-node-disc { stroke-width: 2.5; }
        .acn-hit { fill: transparent; }
        .acn-node-name { font-size: 12.5px; font-weight: 650; letter-spacing: .2px; paint-order: stroke; stroke: #fff; stroke-width: 3px; stroke-linejoin: round; }
        .acn-node-sub { font-size: 9px; letter-spacing: .3px; paint-order: stroke; stroke: #fff; stroke-width: 3px; }
        .acn-node-badge { font-size: 10px; font-weight: 650; font-variant-numeric: tabular-nums; paint-order: stroke; stroke: #fff; stroke-width: 3px; }
        .acn-edge-label { font-size: 9.5px; font-weight: 600; letter-spacing: .2px; paint-order: stroke; stroke: #fff; stroke-width: 3px; stroke-linejoin: round; }
        .acn-loop-text { font-size: 8.5px; font-weight: 600; letter-spacing: .6px; paint-order: stroke; stroke: #fff; stroke-width: 2.5px; }
        .acn-pulse { transform-box: fill-box; transform-origin: center; animation: acn-pulse 3.4s ease-in-out infinite; }
        .acn-ring-spin { transform-box: fill-box; transform-origin: center; animation: acn-spin 24s linear infinite; }
        .acn-particle { pointer-events: none; }
        @keyframes acn-pulse { 0%, 100% { opacity: .16; transform: scale(.96); } 50% { opacity: .38; transform: scale(1.05); } }
        @keyframes acn-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) {
          .acn-pulse, .acn-ring-spin { animation: none; }
          .acn-particle { display: none; }
        }
      `}</style>
      <div className="acn-surface w-full min-w-0 max-w-full overflow-hidden rounded-2xl border border-border bg-white shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-3 py-3 sm:px-4">
          <div className="min-w-0">
            <p className="text-[12.5px] font-semibold">Agent 协作星图 · 程序直通 / 多 Agent 协作 / 人工学习闭环</p>
            <p className="text-muted-foreground mt-0.5 text-[11px]">
              点击任意节点查看该节点的真实统计与 research_run_events 执行日志。
            </p>
          </div>
          <div className="flex flex-col items-start gap-1.5 sm:items-end">
            <span
              className={
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10.5px] font-medium ' +
                (isDemo
                  ? 'border-[#E7D3AE] bg-[#FCF3E3] text-[#8A5A12]'
                  : 'border-[#B9DECF] bg-[#EAF6F1] text-[#14503D]')
              }
              role="status"
            >
              <span
                className={
                  'inline-block size-1.5 rounded-full ' +
                  (isDemo ? 'bg-[#C98B2E]' : hasRealData ? 'bg-[#2C8A6A]' : 'bg-[#A8A79B]')
                }
              />
              {statusText}
            </span>
            <div
              role="group"
              aria-label="可视化状态切换"
              className="border-border bg-muted/60 inline-flex rounded-full border p-0.5"
            >
              <button
                type="button"
                aria-pressed={mode === 'real'}
                onClick={() => setMode('real')}
                className={
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-semibold transition-colors ' +
                  (mode === 'real'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                <Activity className="size-3" /> 真实运行状态
              </button>
              <button
                type="button"
                aria-pressed={mode === 'demo'}
                onClick={() => setMode('demo')}
                className={
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-semibold transition-colors ' +
                  (mode === 'demo'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                <Play className="size-3" /> 架构演示模式
              </button>
            </div>
          </div>
        </div>

        <div className="w-full max-w-full min-w-0 overflow-x-auto">
          <svg
            viewBox={`0 0 ${CANVAS.w} ${CANVAS.h}`}
            className="block h-auto w-full min-w-[760px] sm:min-w-[900px]"
            role="img"
            aria-label="Agent 协作星图：程序直通路径、主控与检索审核 Agent 协作路径、人工审核与经验记忆库学习闭环"
          >
            <defs>
              <pattern id="acn-dot-grid" width="22" height="22" patternUnits="userSpaceOnUse">
                <circle cx="1.4" cy="1.4" r="1" fill="#E7EAF0" />
              </pattern>
              <path id="acn-loop-path" d={LOOP_PATH} />
              <filter id="acn-node-shadow" x="-40%" y="-40%" width="180%" height="180%">
                <feDropShadow dx="0" dy="3" stdDeviation="4" floodColor="#0F172A" floodOpacity="0.06" />
              </filter>
              {(['program', 'agent', 'human'] as NodeFamily[]).map((family) => (
                <marker
                  key={family}
                  id={`acn-arrow-${family}`}
                  viewBox="0 0 8 8"
                  refX="6.6"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0 L8 4 L0 8 z" fill={THEME[family].stroke} />
                </marker>
              ))}
            </defs>

            <rect width={CANVAS.w} height={CANVAS.h} fill="#FFFFFF" />
            <rect width={CANVAS.w} height={CANVAS.h} fill="url(#acn-dot-grid)" />

            <text x={CANVAS.w - 34} y={30} textAnchor="end" className="acn-edge-label" fill="#8A909B">
              {isDemo ? '架构演示 · 模拟数据流' : '真实运行数据驱动'}
            </text>

            {EDGE_LIST.map((edge) => {
              const theme = THEME[edge.family];
              const active = isDemo || edgeFlags[edge.flag];
              const isLoop = edge.id === 'retrieval-loop';
              return (
                <g key={edge.id}>
                  <path
                    d={edge.d}
                    fill="none"
                    stroke={active ? theme.stroke : '#D8DDE6'}
                    strokeWidth={active ? (isLoop ? 1.4 : 1.7) : 1.2}
                    strokeDasharray={edge.dashed ? '5 5' : undefined}
                    strokeLinecap="round"
                    opacity={active ? (isLoop ? 0.6 : 0.86) : 0.55}
                    markerEnd={active && !isLoop ? `url(#acn-arrow-${edge.family})` : undefined}
                  />
                  {active &&
                    !isLoop &&
                    [0, 1].map((index) => (
                      <circle
                        key={`${edge.id}-particle-${index}`}
                        r={2.5}
                        fill={theme.dot}
                        opacity={0.85}
                        className="acn-particle"
                      >
                        <animateMotion
                          dur={`${4.2 + index * 0.9}s`}
                          repeatCount="indefinite"
                          path={edge.d}
                          begin={`${index * 1.9}s`}
                        />
                      </circle>
                    ))}
                  {isLoop && (
                    <text
                      className="acn-loop-text"
                      fill={active ? theme.text : '#9AA1AC'}
                      opacity={active ? 0.95 : 0.5}
                    >
                      <textPath href="#acn-loop-path" startOffset="4%">
                        召回 · 规划 · 调用 · 评估 · 调整
                      </textPath>
                    </text>
                  )}
                  {active && isLoop && (
                    <circle r={2.5} fill={theme.dot} opacity={0.85} className="acn-particle">
                      <animateMotion dur="8s" repeatCount="indefinite" path={LOOP_PATH} />
                    </circle>
                  )}
                  {edge.label && !isLoop && (
                    <text
                      x={edge.lx}
                      y={edge.ly}
                      textAnchor={edge.anchor ?? 'middle'}
                      className="acn-edge-label"
                      fill={active ? theme.text : '#8A909B'}
                      opacity={active ? 1 : 0.5}
                    >
                      {edge.label}
                    </text>
                  )}
                </g>
              );
            })}

            {NODE_LIST.map(renderNode)}
          </svg>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border px-4 py-2.5 text-[11px]">
          <span className="font-semibold">图例</span>
          {(['program', 'agent', 'human'] as NodeFamily[]).map((family) => (
            <span key={family} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: THEME[family].dot }}
              />
              <span style={{ color: THEME[family].text }} className="font-medium">
                {THEME[family].legend}
              </span>
            </span>
          ))}
          <span className="text-muted-foreground ml-auto">
            节点数字来自当前工作区真实记录；虚线表示反馈 / 学习回流，连线密度不代表数量。
          </span>
        </div>
      </div>

      <Sheet open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <SheetContent side="right" className="w-full max-w-[580px] overflow-y-auto">
          {selectedMeta && selectedTheme && selected && (
            <>
              <SheetHeader>
                <div className="flex items-center gap-2.5 pr-8">
                  <span
                    className="flex size-9 shrink-0 items-center justify-center rounded-full border"
                    style={{ borderColor: selectedTheme.stroke, color: selectedTheme.stroke }}
                  >
                    <selectedMeta.icon className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <SheetTitle className="text-[16px]">{selectedMeta.label}</SheetTitle>
                    <SheetDescription className="text-[11.5px]">
                      {selectedMeta.family === 'program'
                        ? '程序处理'
                        : selectedMeta.family === 'agent'
                          ? 'Agent 协作'
                          : '人工反馈与学习'}
                      {selectedMeta.sub ? ` · ${selectedMeta.sub}` : ''}
                    </SheetDescription>
                  </div>
                </div>
                <p className="text-muted-foreground mt-1 text-[12.5px] leading-relaxed">
                  {selectedMeta.role}
                </p>
              </SheetHeader>

              <div className="space-y-4 px-6 pb-6">
                <section>
                  <h3 className="text-[12px] font-semibold">本工作区真实统计</h3>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    {nodeStats.map((stat) => (
                      <div key={stat.label} className="border-border rounded-lg border px-2.5 py-2">
                        <p className="text-muted-foreground text-[10.5px]">{stat.label}</p>
                        <p className="mt-0.5 text-[13px] font-semibold tabular-nums">{stat.value}</p>
                        {stat.hint && (
                          <p className="text-muted-foreground mt-0.5 text-[9.5px] leading-snug">{stat.hint}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>

                {(selected === 'memory' || selected === 'retrieval') && (
                  <section className="rounded-xl border border-[#E7D3AE] bg-[#FCF8F0] px-3.5 py-3">
                    <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-[#8A5A12]">
                      <RotateCcw className="size-3.5" /> 经验召回 recalled ≠ 学习收益 applied / verified
                    </h3>
                    <div className="mt-2 grid grid-cols-3 gap-1.5 text-center">
                      <div className="bg-card rounded-lg border border-[#EFE1C7] px-2 py-1.5">
                        <p className="text-[9.5px] text-[#8A5A12]">召回 recalled</p>
                        <p className="mt-0.5 text-[14px] font-semibold tabular-nums">{totalRecallCount}</p>
                      </div>
                      <div className="bg-card rounded-lg border border-[#EFE1C7] px-2 py-1.5">
                        <p className="text-[9.5px] text-[#8A5A12]">应用 applied</p>
                        <p className="mt-0.5 text-[14px] font-semibold tabular-nums">{aggregates.appliedCases}</p>
                      </div>
                      <div className="bg-card rounded-lg border border-[#EFE1C7] px-2 py-1.5">
                        <p className="text-[9.5px] text-[#8A5A12]">验证 verified</p>
                        <p className="mt-0.5 text-[11px] font-semibold">未单独追踪</p>
                      </div>
                    </div>
                    <p className="mt-2 text-[10.5px] leading-relaxed text-[#8A5A12]">
                      召回为真实埋点次数；应用为 trace 中 experience_strategy_applied 的案例数；
                      两者都不等于学习收益，效果需后续任务对照验证，此处不折算节省。
                    </p>
                    {selected === 'memory' && (experienceSummary?.recent_recalls?.length ?? 0) > 0 && (
                      <div className="mt-2.5">
                        <p className="text-[10.5px] font-medium text-[#8A5A12]">最近召回记录</p>
                        <ul className="mt-1 space-y-1">
                          {(experienceSummary?.recent_recalls ?? []).slice(0, 3).map((recall) => (
                            <li
                              key={recall.id}
                              className="bg-card flex flex-wrap items-baseline gap-x-2 rounded-md border border-[#EFE1C7] px-2 py-1 text-[10.5px]"
                            >
                              <span className="font-medium">
                                {recall.experience_title || '未命名经验'}
                              </span>
                              <span className="text-muted-foreground">{formatStamp(recall.created_at)}</span>
                              {recall.actor && (
                                <span className="text-muted-foreground">
                                  {ACTOR_LABELS[recall.actor] ?? recall.actor}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </section>
                )}

                {selected === 'retrieval' && (
                  <section>
                    <h3 className="flex items-center gap-1.5 text-[12px] font-semibold">
                      <RotateCcw className="size-3.5" /> 检索自主迭代回路
                    </h3>
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {LOOP_STEPS.map((step, index) => (
                        <span key={step} className="inline-flex items-center gap-1">
                          <span className="border-border bg-card rounded-md border px-2 py-0.5 text-[10.5px]">
                            {step}
                          </span>
                          {index < LOOP_STEPS.length - 1 && (
                            <ArrowRight className="text-muted-foreground size-3" />
                          )}
                        </span>
                      ))}
                    </div>
                    <p className="text-muted-foreground mt-1.5 text-[10.5px]">
                      停止条件：证据充分自动停止、人工随时停止、全局安全预算兜底。
                    </p>
                  </section>
                )}

                <section>
                  <h3 className="text-[12px] font-semibold">相关工具调用</h3>
                  {toolChips.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {toolChips.map((chip) => (
                        <span
                          key={chip.label}
                          className="border-border bg-card inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10.5px]"
                        >
                          {chip.label}
                          <span className="text-muted-foreground tabular-nums">{chip.count} 次</span>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-muted-foreground mt-1.5 text-[10.5px]">
                      已加载的最近运行中未记录该节点的工具调用。
                    </p>
                  )}
                </section>

                <section>
                  <div className="flex flex-wrap items-baseline justify-between gap-1">
                    <h3 className="text-[12px] font-semibold">真实执行日志 · research_run_events</h3>
                    {selectedRun && (
                      <span className="text-muted-foreground text-[10px]">
                        {selectedRun.panda_name || selectedRun.query || '定向采集任务'} ·{' '}
                        {formatStamp(selectedRun.created_at)}
                      </span>
                    )}
                  </div>
                  {logLoading && (
                    <p className="text-muted-foreground mt-2 text-[11px]">正在读取运行日志…</p>
                  )}
                  {!logLoading && logError && (
                    <p className="mt-2 text-[11px] text-[var(--pw-amber)]">日志读取失败：{logError}</p>
                  )}
                  {!logLoading && !logError && logSnippet.length === 0 && (
                    <p className="text-muted-foreground mt-2 text-[11px]">
                      {selectedRun
                        ? '该节点在最近一次运行中没有匹配的执行日志。'
                        : '当前工作区还没有可读取的运行记录。'}
                    </p>
                  )}
                  {!logLoading && !logError && logSnippet.length > 0 && (
                    <ul className="border-border mt-2 divide-y divide-border rounded-lg border">
                      {logSnippet.map((event) => (
                        <li key={event.id} className="flex flex-wrap items-baseline gap-x-2 px-2.5 py-1.5 text-[10.5px]">
                          <span className="text-muted-foreground tabular-nums">
                            {formatClock(event.created_at)}
                          </span>
                          <span className="border-border bg-muted/70 rounded px-1.5 py-0.5 text-[9.5px] font-medium">
                            {ACTOR_LABELS[event.actor] ?? event.actor} · {event.kind}
                          </span>
                          <span className="min-w-0 flex-1 leading-snug">{event.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="text-muted-foreground mt-1.5 text-[10px]">
                    仅展示真实保存的事件；没有记录时保持空白，不补造执行轨迹。
                  </p>
                </section>

                <button
                  type="button"
                  onClick={() => handleAction(selected)}
                  className="text-primary border-border bg-card inline-flex w-full items-center justify-center gap-1.5 rounded-full border px-4 py-2 text-[12px] font-semibold hover:bg-accent"
                >
                  {ACTION_LABELS[selected].label} <ArrowRight className="size-3.5" />
                </button>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
