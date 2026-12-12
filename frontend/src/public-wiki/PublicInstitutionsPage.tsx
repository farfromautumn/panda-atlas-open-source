import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, ExternalLink, MapPin, RefreshCw, Sprout } from 'lucide-react';
import {
  fetchPublicInstitutions,
  publicMediaUrl,
  type PublicInstitutionCard,
  type PublicInstitutionPanda,
  type PublicInstitutionsResponse,
} from './publicApi';

/** 旧版 / 灰度接口可能用不同字段名，读取时统一归一化。 */
type RawInstitution = PublicInstitutionCard & {
  panda_count?: number;
  recorded_pandas?: number;
  official_site_url?: string | null;
  photo_url?: string | null;
  sample_pandas?: Array<PublicInstitutionPanda & { id?: string }>;
};

interface InstitutionEntry {
  name: string;
  region: string;
  country: string;
  province: string;
  livingCount: number;
  totalCount: number;
  coverUrl: string | null;
  officialUrl: string | null;
  samplePandas: Array<{ key: string; legacyId: string; name: string; photoUrl: string | null }>;
}

function trimOrNull(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text : null;
}

function safeExternalUrl(value: unknown): string | null {
  const url = trimOrNull(value);
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function normalizeNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function seedInitial(name: string): string {
  return name.trim().slice(0, 1) || '熊';
}

function normalizeInstitution(raw: RawInstitution): InstitutionEntry {
  const country = trimOrNull(raw.country) ?? '';
  const province = trimOrNull(raw.province) ?? '';
  const livingCount = normalizeNumber(
    raw.living_count,
    normalizeNumber(raw.panda_count, normalizeNumber(raw.total_pandas, 0)),
  );
  const collected = raw.collected_pandas ?? raw.recorded_pandas;
  const totalCount = normalizeNumber(
    raw.total_count,
    typeof collected === 'number'
      ? collected
      : normalizeNumber(raw.total_pandas, livingCount),
  );
  const cover = trimOrNull(raw.cover_photo_url) ?? trimOrNull(raw.photo_url);
  const samples = Array.isArray(raw.sample_pandas) ? raw.sample_pandas : [];
  return {
    name: trimOrNull(raw.name) ?? '未命名机构',
    region: province || country,
    country,
    province,
    livingCount,
    totalCount,
    coverUrl: cover ? publicMediaUrl(cover) : null,
    officialUrl: safeExternalUrl(raw.official_url) ?? safeExternalUrl(raw.official_site_url),
    samplePandas: samples
      .map((panda, index) => {
        const legacyId = trimOrNull(panda.legacy_panda_id) ?? trimOrNull((panda as { id?: string }).id) ?? '';
        const name = trimOrNull(panda.name) ?? '';
        return {
          key: `${legacyId || name || 'panda'}-${index}`,
          legacyId,
          name: name || '待考个体',
          photoUrl: panda.photo_url ? publicMediaUrl(panda.photo_url) : null,
        };
      })
      .filter((panda) => Boolean(panda.name))
      .slice(0, 3),
  };
}

const PandaMiniAvatar: React.FC<{ panda: InstitutionEntry['samplePandas'][number] }> = ({ panda }) => {
  const [broken, setBroken] = useState(false);
  const showPhoto = Boolean(panda.photoUrl) && !broken;
  const content = showPhoto ? (
    <img src={panda.photoUrl as string} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
  ) : (
    <span aria-hidden="true">{seedInitial(panda.name)}</span>
  );
  return panda.legacyId ? (
    <a
      className="pw-inst-avatar"
      href={`#/panda/${encodeURIComponent(panda.legacyId)}`}
      title={panda.name}
      aria-label={`打开 ${panda.name} 的公开档案`}
    >
      {content}
    </a>
  ) : (
    <span className="pw-inst-avatar" title={panda.name} aria-label={panda.name}>
      {content}
    </span>
  );
};

const InstitutionCard: React.FC<{ item: InstitutionEntry }> = ({ item }) => {
  const [coverBroken, setCoverBroken] = useState(false);
  const showCover = Boolean(item.coverUrl) && !coverBroken;
  const meta: string[] = [];
  const place = [item.country, item.province].filter(Boolean).join(' / ');
  if (place) meta.push(place);
  meta.push(`现居 ${item.livingCount} 只`);
  if (item.totalCount > item.livingCount) {
    meta.push(`收录 ${item.totalCount} 只`);
  }

  return (
    <article className="pw-inst-card">
      <div className="pw-inst-cover">
        {showCover ? (
          <img
            src={item.coverUrl as string}
            alt={`${item.name} 的代表性熊猫照片`}
            loading="lazy"
            decoding="async"
            onError={() => setCoverBroken(true)}
          />
        ) : (
          <div className="pw-inst-cover-fallback" aria-hidden="true">
            <Sprout size={30} strokeWidth={1.4} />
            <span>暂无授权封面</span>
          </div>
        )}
        {item.samplePandas.length > 0 && (
          <div className="pw-inst-avatars" aria-label={`${item.name} 的样本个体`}>
            {item.samplePandas.map((panda) => (
              <PandaMiniAvatar key={panda.key} panda={panda} />
            ))}
          </div>
        )}
      </div>
      <div className="pw-inst-body">
        <h2 className="pw-inst-name">{item.name}</h2>
        <p className="pw-inst-meta">
          <MapPin size={13} aria-hidden="true" />
          <span>{meta.join(' · ')}</span>
        </p>
        <div className="pw-inst-actions">
          <a className="pw-inst-action pw-inst-action-primary" href={`#/?institution=${encodeURIComponent(item.name)}`}>
            看该园熊猫 <ArrowRight size={13} aria-hidden="true" />
          </a>
          {item.officialUrl && (
            <a
              className="pw-inst-action"
              href={item.officialUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              官网 <ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>
    </article>
  );
};

const CardSkeleton: React.FC = () => (
  <div className="pw-inst-card pw-inst-skeleton" aria-hidden="true">
    <div className="pw-inst-cover pw-skeleton" />
    <div className="pw-inst-body">
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '62%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '84%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '48%' }} />
    </div>
  </div>
);

export const PublicInstitutionsPage: React.FC = () => {
  const [payload, setPayload] = useState<PublicInstitutionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [region, setRegion] = useState('全部');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchPublicInstitutions(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setPayload(response);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPayload(null);
        setError('暂时无法加载园所基地名录，请稍后重试。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [retryToken]);

  const items = useMemo<InstitutionEntry[]>(() => {
    const rawItems = Array.isArray(payload?.items) ? payload.items : [];
    return rawItems
      .map(normalizeInstitution)
      .sort(
        (a, b) =>
          b.livingCount - a.livingCount ||
          b.totalCount - a.totalCount ||
          a.name.localeCompare(b.name, 'zh-Hans-CN'),
      );
  }, [payload]);

  const regionOptions = useMemo(() => {
    const counts = new Map<string, number>();
    items.forEach((item) => {
      const key = item.province || item.country;
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    if (counts.size > 0) {
      return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
        .map(([name]) => name);
    }
    const summaryProvinces = Array.isArray(payload?.summary?.provinces)
      ? payload.summary.provinces.map((name) => trimOrNull(name)).filter((v): v is string => Boolean(v))
      : [];
    if (summaryProvinces.length > 0) return summaryProvinces;
    const apiProvinces = payload?.filters?.provinces ?? [];
    const apiCountries = payload?.filters?.countries ?? [];
    return Array.from(
      new Set(
        [...apiProvinces, ...apiCountries]
          .map((entry) => trimOrNull(entry?.name))
          .filter((name): name is string => Boolean(name)),
      ),
    );
  }, [items, payload]);

  const total = payload?.summary?.institution_count ?? items.length;
  const visibleItems = region === '全部'
    ? items
    : items.filter((item) => item.province === region || item.country === region || item.region === region);

  return (
    <div className="pw-inst-page">
      <nav className="pw-breadcrumb" aria-label="面包屑">
        <a href="#/">熊猫百科</a>
        <span aria-hidden="true">›</span>
        <span aria-current="page">园所基地</span>
      </nav>

      <header className="pw-inst-head">
        <p className="pw-eyebrow">公开熊猫百科 · 已审核机构档案</p>
        <h1 className="pw-page-title">动物园与繁育基地大全</h1>
        <p className="pw-page-sub">
          按已审核档案中的现居机构聚合，共 <strong>{total}</strong> 家 · 每一家都可查看收录的熊猫个体。
        </p>
      </header>

      {regionOptions.length > 0 && (
        <div className="pw-inst-filters" role="group" aria-label="按所在地区筛选园所">
          <span className="pw-inst-filter-label">所在地区</span>
          <button
            type="button"
            className={region === '全部' ? 'pw-inst-pill pw-inst-pill-active' : 'pw-inst-pill'}
            aria-pressed={region === '全部'}
            onClick={() => setRegion('全部')}
          >
            全部
          </button>
          {regionOptions.map((name) => (
            <button
              key={name}
              type="button"
              className={region === name ? 'pw-inst-pill pw-inst-pill-active' : 'pw-inst-pill'}
              aria-pressed={region === name}
              onClick={() => setRegion(name)}
            >
              {name}
            </button>
          ))}
        </div>
      )}

      {loading && (
        <div className="pw-inst-grid" aria-busy="true">
          {Array.from({ length: 8 }, (_, index) => <CardSkeleton key={index} />)}
        </div>
      )}

      {!loading && error && (
        <div className="pw-state pw-state-error" role="alert">
          <p>{error}</p>
          <button type="button" className="pw-outline-button" onClick={() => setRetryToken((value) => value + 1)}>
            <RefreshCw size={14} /> 重试
          </button>
        </div>
      )}

      {!loading && !error && visibleItems.length === 0 && (
        <div className="pw-state">
          <Sprout size={26} strokeWidth={1.4} />
          <p>该地区暂无已收录的园所基地。</p>
          <p className="pw-muted">试试切换到「全部」，或稍后再来查看。</p>
        </div>
      )}

      {!loading && !error && visibleItems.length > 0 && (
        <div className="pw-inst-grid">
          {visibleItems.map((item) => (
            <InstitutionCard key={`${item.name}-${item.region}`} item={item} />
          ))}
        </div>
      )}
    </div>
  );
};
