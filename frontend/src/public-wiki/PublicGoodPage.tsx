import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BadgeCheck,
  BookOpen,
  CircleAlert,
  ExternalLink,
  HeartHandshake,
  MapPin,
  MapPinned,
  RefreshCw,
  Search,
  ShieldCheck,
  Sprout,
  Users,
} from 'lucide-react';

import { getApiBaseUrl } from '../services/config';
import { apiUnavailableMessage } from '../services/coldStart';
import './publicGoodTrace.css';

// ---------------------------------------------------------------------------
// API 类型（只声明页面实际读取的字段，旧快照允许缺失）
// ---------------------------------------------------------------------------

interface Metrics {
  total_pandas: number;
  captive_with_wild_ancestor_count: number;
  explicit_habitat_or_reserve_count: number;
  true_panda_village_count: number;
  unverified_origin_count: number;
}

interface Traceability {
  generated_at: string;
  source_note: string;
  metrics: Metrics;
  moderation: { pending: number; approved: number; note: string };
}

interface Contribution {
  id: string;
  kind: string;
  kind_label: string;
  panda_id: string | null;
  panda_name: string;
  title: string;
  content: string;
  source_clue: string;
  contributor_name: string;
  region_tag: string;
  status: 'pending' | 'approved' | 'rejected';
  review_note: string;
  reviewer: string;
  created_at: string;
  reviewed_at: string | null;
}

interface ContributionWall {
  stats: { pending: number; approved: number; total: number };
  items: Contribution[];
}

type FormKind = 'supplement' | 'correction' | 'village_clue' | 'volunteer_claim';

const FORM_KINDS: Array<{
  value: FormKind;
  label: string;
  hint: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
}> = [
  { value: 'supplement', label: '资料补充', hint: '补充出生地、迁移与生平，附来源线索。', icon: BookOpen },
  { value: 'correction', label: '事实纠错', hint: '提交冲突线索与原文依据，由审核员核对。', icon: CircleAlert },
  { value: 'village_clue', label: '栖息地与村落线索', hint: '提供保护区、熊猫村与地名线索。', icon: MapPinned },
  { value: 'volunteer_claim', label: '志愿者守护认领', hint: '认领个体，参与后续生态记录回访。', icon: HeartHandshake },
];

const API_BASE = getApiBaseUrl();

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(apiUnavailableMessage(API_BASE));
  }
  if (!response.ok) {
    throw new Error(`请求失败（${response.status}）`);
  }
  return (await response.json()) as T;
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { detail?: unknown };
    if (typeof payload.detail === 'string') {
      if (payload.detail === 'mirror_read_only') return '当前为只读镜像部署，暂不接受公众投稿。';
      return payload.detail;
    }
    if (Array.isArray(payload.detail)) return '请检查必填项与字数上限后重试。';
  } catch {
    /* 忽略非 JSON 错误体 */
  }
  return `请求失败（${response.status}）`;
}

function formatDate(value: string | null): string {
  if (!value) return '时间待考';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function safeSourceLink(clue: string): string | null {
  const trimmed = clue.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : null;
}

const MetricTile: React.FC<{ value: number; label: string; tone: string }> = ({
  value,
  label,
  tone,
}) => (
  <article className={`pgt-metric pgt-tone-${tone}`}>
    <strong>{value.toLocaleString('zh-CN')}</strong>
    <span>{label}</span>
  </article>
);

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

export const PublicGoodPage: React.FC = () => {
  const [trace, setTrace] = useState<Traceability | null>(null);
  const [traceError, setTraceError] = useState('');
  const [traceLoading, setTraceLoading] = useState(true);
  const [retryToken, setRetryToken] = useState(0);

  const [wall, setWall] = useState<ContributionWall | null>(null);
  const [wallError, setWallError] = useState('');
  const [wallLoading, setWallLoading] = useState(true);

  const [kind, setKind] = useState<FormKind>('supplement');
  const [pandaId, setPandaId] = useState('');
  const [pandaName, setPandaName] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [sourceClue, setSourceClue] = useState('');
  const [contributor, setContributor] = useState('');
  const [regionTag, setRegionTag] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [receipt, setReceipt] = useState<{ id: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setTraceLoading(true);
    setTraceError('');
    requestJson<Traceability>('/api/v1/public/traceability', controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        setTrace(payload);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setTrace(null);
        setTraceError(error instanceof Error ? error.message : '无法加载溯源数据。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setTraceLoading(false);
      });
    return () => controller.abort();
  }, [retryToken]);

  const loadWall = useCallback((signal?: AbortSignal) => {
    setWallLoading(true);
    setWallError('');
    return requestJson<ContributionWall>('/api/v1/public/contributions', signal)
      .then((payload) => {
        if (signal?.aborted) return;
        setWall(payload);
      })
      .catch((error: unknown) => {
        if (signal?.aborted) return;
        setWall(null);
        setWallError(error instanceof Error ? error.message : '无法加载共建墙。');
      })
      .finally(() => {
        if (!signal?.aborted) setWallLoading(false);
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadWall(controller.signal);
    return () => controller.abort();
  }, [loadWall]);

  const selectedKind = FORM_KINDS.find((option) => option.value === kind) ?? FORM_KINDS[0];
  const canSubmit = useMemo(
    () => title.trim().length > 0 && content.trim().length > 0 && !submitting,
    [title, content, submitting],
  );

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setFormError('');
    setReceipt(null);
    try {
      const response = await fetch(`${API_BASE}/api/v1/public/contributions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          kind,
          panda_id: pandaId.trim(),
          panda_name: pandaName.trim(),
          title: title.trim(),
          content: content.trim(),
          source_clue: sourceClue.trim(),
          contributor_name: contributor.trim(),
          region_tag: regionTag.trim(),
        }),
      });
      if (!response.ok) {
        throw new Error(await errorMessage(response));
      }
      const created = (await response.json()) as Contribution;
      setReceipt({ id: created.id });
      setTitle('');
      setContent('');
      setSourceClue('');
      void loadWall();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '提交失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  const metrics = trace?.metrics;
  const pendingCount = wall?.stats.pending ?? trace?.moderation.pending ?? 0;
  const approvedCount = wall?.stats.approved ?? trace?.moderation.approved ?? 0;

  return (
    <div className="pgt-page">
      <section className="pgt-hero">
        <p className="pgt-eyebrow">熊猫万象 · 公益计划 · 真实溯源</p>
        <h1>让每一段祖籍，都经得起原文核对</h1>
        <p className="pgt-hero-sub">
          从已审核底库出发，逐条核对祖籍、出生地与野生祖先；没有一手依据的字段如实留白。
        </p>
      </section>

      <section className="pgt-section" aria-labelledby="pgt-trace-title">
        <div className="pgt-section-head">
          <span className="pgt-section-index">01</span>
          <div>
            <h2 id="pgt-trace-title">溯源总览</h2>
            <p>数字均来自已审核底库的确定性统计，缺证据即留白。</p>
          </div>
          <button
            type="button"
            className="pgt-refresh"
            onClick={() => setRetryToken((value) => value + 1)}
            disabled={traceLoading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            重新统计
          </button>
        </div>

        {traceLoading && !trace && (
          <div className="pgt-state" role="status">
            <Sprout size={18} aria-hidden="true" />
            正在基于已审核底库计算溯源统计…
          </div>
        )}

        {traceError && !traceLoading && (
          <div className="pgt-state pgt-state-error" role="alert">
            <CircleAlert size={18} aria-hidden="true" />
            <span>{traceError}</span>
            <button type="button" onClick={() => setRetryToken((value) => value + 1)}>
              重试
            </button>
          </div>
        )}

        {metrics && (
          <div className="pgt-metrics">
            <MetricTile value={metrics.total_pandas} label="已审核个体" tone="indigo" />
            <MetricTile value={metrics.captive_with_wild_ancestor_count} label="可追溯野生祖先" tone="teal" />
            <MetricTile value={metrics.explicit_habitat_or_reserve_count} label="栖息地/保护区" tone="clay" />
            <MetricTile value={metrics.true_panda_village_count} label="可核对村落" tone="gold" />
            <MetricTile value={metrics.unverified_origin_count} label="待核实线索" tone="muted" />
          </div>
        )}

        <div className="pgt-doorways">
          <a className="pgt-doorway" href="#/homes">
            <span className="pgt-doorway-kicker">熊猫家园</span>
            <strong>前往「熊猫家园」探索村县与山系</strong>
            <span>从繁育基地到山林村落，圈养场所与野生栖息地分栏标记。</span>
            <em>
              立即前往 <ArrowRight size={13} aria-hidden="true" />
            </em>
          </a>
          <a className="pgt-doorway pgt-doorway-people" href="#/guardians">
            <span className="pgt-doorway-kicker">熊猫守护者</span>
            <strong>前往「熊猫守护者」了解一线巡护与团队</strong>
            <span>护林员、饲养员与公益团队的真实故事，先审核后公开。</span>
            <em>
              立即前往 <ArrowRight size={13} aria-hidden="true" />
            </em>
          </a>
        </div>
      </section>

      <section className="pgt-section" aria-labelledby="pgt-join-title">
        <div className="pgt-section-head">
          <span className="pgt-section-index">02</span>
          <div>
            <h2 id="pgt-join-title">参与共建：真实投稿，先审后公开</h2>
            <p>提交后进入审核队列，通过后才公开。</p>
          </div>
          <span className="pgt-queue-pill">
            <Users size={13} aria-hidden="true" />
            待审 {pendingCount} · 已公开 {approvedCount}
          </span>
        </div>

        <div className="pgt-form-layout">
          <form className="pgt-form" onSubmit={submit}>
            <div className="pgt-kind-tabs" role="tablist" aria-label="投稿类型">
              {FORM_KINDS.map((option) => {
                const Icon = option.icon;
                const active = option.value === kind;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={active ? 'pgt-kind pgt-kind-active' : 'pgt-kind'}
                    onClick={() => setKind(option.value)}
                  >
                    <Icon size={16} />
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </div>
            <p className="pgt-kind-hint">{selectedKind.hint}</p>

            <div className="pgt-field-row">
              <label className="pgt-field">
                <span>熊猫名称（可选）</span>
                <input
                  value={pandaName}
                  onChange={(event) => setPandaName(event.target.value)}
                  maxLength={60}
                  placeholder="例如：冰冰"
                />
              </label>
              <label className="pgt-field">
                <span>档案 ID（可选）</span>
                <input
                  value={pandaId}
                  onChange={(event) => setPandaId(event.target.value)}
                  maxLength={64}
                  placeholder="公开档案的 legacy id"
                  inputMode="numeric"
                />
              </label>
            </div>

            <label className="pgt-field">
              <span>
                标题 <em>{title.length}/80</em>
              </span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={80}
                required
                placeholder="一句话说明这条线索"
              />
            </label>

            <label className="pgt-field">
              <span>
                详细说明 <em>{content.length}/2000</em>
              </span>
              <textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                maxLength={2000}
                required
                rows={5}
                placeholder="写清事实、时间与地点；如有原文，请尽量引用原句。"
              />
            </label>

            <label className="pgt-field">
              <span>来源链接 / 线索（可选）</span>
              <input
                value={sourceClue}
                onChange={(event) => setSourceClue(event.target.value)}
                maxLength={500}
                placeholder="官方页面链接、机构简报页码或可核实的口述来源"
              />
            </label>

            <div className="pgt-field-row">
              <label className="pgt-field">
                <span>提交人称呼（可选）</span>
                <input
                  value={contributor}
                  onChange={(event) => setContributor(event.target.value)}
                  maxLength={40}
                  placeholder="志愿者 / 机构 / 匿名"
                />
              </label>
              <label className="pgt-field">
                <span>地区标签（可选）</span>
                <input
                  value={regionTag}
                  onChange={(event) => setRegionTag(event.target.value)}
                  maxLength={60}
                  placeholder="例如：四川 · 宝兴"
                />
              </label>
            </div>

            <div className="pgt-form-foot">
              <p>
                <ShieldCheck size={14} aria-hidden="true" />
                提交即表示同意由审核人员核对来源；未通过审核的线索不会公开。
              </p>
              <button type="submit" className="pgt-submit" disabled={!canSubmit}>
                {submitting ? '正在提交…' : '提交审核'}
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            </div>

            {formError && (
              <div className="pgt-form-message pgt-form-error" role="alert">
                <CircleAlert size={15} aria-hidden="true" />
                {formError}
              </div>
            )}

            {receipt && (
              <div className="pgt-form-message pgt-form-receipt" role="status">
                <BadgeCheck size={16} aria-hidden="true" />
                <div>
                  <strong>已进入机构审核队列 · 待审 #{receipt.id.slice(0, 8)}</strong>
                  <span>审核通过后才会出现在下方共建墙，请保留此编号以便查询。</span>
                </div>
              </div>
            )}
          </form>

          <aside className="pgt-form-aside">
            <h3>审核规则</h3>
            <ul>
              <li>只接受可追溯来源，冲突说法并列保留。</li>
              <li>涉及隐私与未授权影像不公开。</li>
              <li>人工审核通过后才进入公开共建墙。</li>
            </ul>
          </aside>
        </div>
      </section>

      <section className="pgt-section" aria-labelledby="pgt-wall-title">
        <div className="pgt-section-head">
          <span className="pgt-section-index">03</span>
          <div>
            <h2 id="pgt-wall-title">已公开的共建线索</h2>
            <p>这里只显示人工批准的条目；零条时保持空态，不使用任何示例数据填充。</p>
          </div>
          <span className="pgt-queue-pill">
            <BadgeCheck size={13} aria-hidden="true" />
            已公开 {approvedCount}
          </span>
        </div>

        {wallLoading && !wall && (
          <div className="pgt-state" role="status">
            <RefreshCw size={17} aria-hidden="true" />
            正在读取已审核共建条目…
          </div>
        )}

        {wallError && !wallLoading && (
          <div className="pgt-state pgt-state-error" role="alert">
            <CircleAlert size={17} aria-hidden="true" />
            <span>{wallError}</span>
            <button type="button" onClick={() => void loadWall()}>
              重试
            </button>
          </div>
        )}

        {wall && wall.items.length === 0 && (
          <div className="pgt-wall-empty">
            <Sprout size={26} strokeWidth={1.5} aria-hidden="true" />
            <h3>还没有已公开的共建条目</h3>
            <p>欢迎成为第一位贡献者：提交一条可核实的线索，通过审核后会出现在这里。</p>
            <button
              type="button"
              className="pgt-empty-cta"
              onClick={() => {
                document.getElementById('pgt-join-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              去提交第一条线索
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {wall && wall.items.length > 0 && (
          <div className="pgt-wall">
            {wall.items.map((item) => {
              const link = safeSourceLink(item.source_clue);
              return (
                <article key={item.id} className="pgt-wall-card">
                  <div className="pgt-wall-head">
                    <span className={`pgt-wall-kind pgt-kind-${item.kind}`}>{item.kind_label}</span>
                    <time dateTime={item.reviewed_at ?? item.created_at}>
                      {formatDate(item.reviewed_at ?? item.created_at)}
                    </time>
                  </div>
                  <h3>{item.title}</h3>
                  <p className="pgt-wall-content">{item.content}</p>
                  <div className="pgt-wall-meta">
                    {item.panda_id && (
                      <a href={`#/panda/${encodeURIComponent(item.panda_id)}`} className="pgt-wall-panda">
                        <Search size={12} aria-hidden="true" />
                        {item.panda_name || item.panda_id}
                      </a>
                    )}
                    {item.region_tag && (
                      <span>
                        <MapPin size={12} aria-hidden="true" />
                        {item.region_tag}
                      </span>
                    )}
                    <span>{item.contributor_name || '匿名贡献者'}</span>
                  </div>
                  {item.source_clue && (
                    <p className="pgt-wall-source">
                      来源线索：
                      {link ? (
                        <a href={link} target="_blank" rel="noopener noreferrer">
                          {item.source_clue}
                          <ExternalLink size={11} aria-hidden="true" />
                        </a>
                      ) : (
                        item.source_clue
                      )}
                    </p>
                  )}
                  {item.review_note && <p className="pgt-wall-review">审核备注：{item.review_note}</p>}
                </article>
              );
            })}
          </div>
        )}

        {trace && (
          <p className="pgt-source-foot">
            {trace.source_note}
            <span>统计生成时间：{formatDate(trace.generated_at)}</span>
          </p>
        )}
      </section>
    </div>
  );
};
