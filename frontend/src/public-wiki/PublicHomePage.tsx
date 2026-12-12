import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  Images,
  MapPin,
  RefreshCw,
  Search,
  Sprout,
  Video,
} from 'lucide-react';
import { PublicHeroCarousel } from './PublicHeroCarousel';
import {
  fetchPublicFilters,
  fetchPublicPandas,
  lifeStatusLabel,
  locationSuffixLabel,
  publicMediaUrl,
  PublicApiError,
  type PublicCard,
  type PublicFilters,
  type PublicLifeStatus,
} from './publicApi';

const PAGE_SIZE = 24;

const SORT_OPTIONS = [
  { value: 'updated_desc', label: '最近更新' },
  { value: 'studbook_asc', label: '谱系号排序' },
  { value: 'kinship_first', label: '亲缘优先' },
] as const;

const SEX_OPTIONS = [
  { value: '', label: '全部性别' },
  { value: '雌性', label: '雌性' },
  { value: '雄性', label: '雄性' },
] as const;

function cardHref(card: PublicCard): string {
  return `#/panda/${encodeURIComponent(card.legacy_panda_id)}`;
}

const PandaCard: React.FC<{ card: PublicCard }> = ({ card }) => {
  const [broken, setBroken] = useState(false);
  const showPhoto = Boolean(card.photo_url) && !broken;
  return (
    <a className="pw-card" href={cardHref(card)}>
      <div className="pw-card-media">
        {showPhoto ? (
          <img
            src={publicMediaUrl(card.photo_url as string)}
            alt={`${card.name} 的照片`}
            loading="lazy"
            decoding="async"
            onError={() => setBroken(true)}
          />
        ) : (
          <div className="pw-card-placeholder" aria-hidden="true">
            <Sprout size={30} strokeWidth={1.4} />
            <span>暂无授权照片</span>
          </div>
        )}
        <span className={`pw-status-dot pw-status-${card.life_status}`}>
          {lifeStatusLabel(card.life_status)}
        </span>
        {(card.photo_count > 1 || card.has_video) && (
          <span className="pw-card-media-badges" aria-hidden="true">
            {card.photo_count > 1 && (
              <span className="pw-card-media-pill">
                <Images size={11} />
                {card.photo_count}
              </span>
            )}
            {card.has_video && (
              <span className="pw-card-media-pill pw-card-media-pill-video">
                <Video size={11} />
              </span>
            )}
          </span>
        )}
      </div>
      <div className="pw-card-body">
        <div className="pw-card-title-row">
          <h3>{card.name}</h3>
          {card.studbook_id && <span className="pw-mono">#{card.studbook_id}</span>}
        </div>
        <p className="pw-card-meta">
          {[card.gender, card.age_label, card.birth_date ? `${card.birth_date} 出生` : null]
            .filter(Boolean)
            .join(' · ') || '性别与出生日期待考'}
        </p>
        <p className="pw-card-location">
          <MapPin size={13} />
          <span>
            {card.display_location || '地点待考'}
            {card.life_status !== 'living' && (
              <em>（{locationSuffixLabel(card.location_label_type, card.life_status)}）</em>
            )}
          </span>
        </p>
        <p className="pw-card-kinship">
          已收录亲属 <strong>{card.kinship_count}</strong> 位
          <ArrowRight size={13} />
        </p>
      </div>
    </a>
  );
};

const CardSkeleton: React.FC = () => (
  <div className="pw-card pw-skeleton-card" aria-hidden="true">
    <div className="pw-card-media pw-skeleton" />
    <div className="pw-card-body">
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '55%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '80%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '65%' }} />
    </div>
  </div>
);

export const PublicHomePage: React.FC = () => {
  const [filters, setFilters] = useState<PublicFilters | null>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [lifeStatus, setLifeStatus] = useState<'all' | PublicLifeStatus>('all');
  const [institution, setInstitution] = useState('');
  const [country, setCountry] = useState('');
  const [gender, setGender] = useState('');
  const [sort, setSort] = useState<'updated_desc' | 'studbook_asc' | 'kinship_first'>('updated_desc');
  const [items, setItems] = useState<PublicCard[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [loadMoreError, setLoadMoreError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const listingRequest = useRef<{ controller: AbortController; paging: boolean } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchPublicFilters(controller.signal)
      .then((data) => { if (!controller.signal.aborted) setFilters(data); })
      .catch(() => { if (!controller.signal.aborted) setFilters(null); });
    return () => controller.abort();
  }, [retryToken]);

  // 支持园所基地 / 深链携带的筛选：`#/?institution=...`、`#/?country=...`、`#/?q=...`
  // 以及导航「全部大熊猫」的 `#/?view=all` 平滑滚动。
  useEffect(() => {
    const applyHashFilters = () => {
      const raw = window.location.hash || '';
      const queryIndex = raw.indexOf('?');
      const params = new URLSearchParams(queryIndex >= 0 ? raw.slice(queryIndex + 1) : '');
      setInstitution(params.get('institution') ?? '');
      setCountry(params.get('country') ?? '');
      const keyword = (params.get('q') ?? '').trim();
      if (keyword) {
        setQuery(keyword);
        setDebouncedQuery(keyword);
      }
      if (params.get('view') === 'all') {
        window.setTimeout(() => {
          document.getElementById('all-pandas')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 140);
      }
    };
    applyHashFilters();
    window.addEventListener('hashchange', applyHashFilters);
    return () => window.removeEventListener('hashchange', applyHashFilters);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const request = { controller: new AbortController(), paging: false };
    listingRequest.current = request;
    const { signal } = request.controller;
    setLoading(true);
    setError('');
    setLoadMoreError('');
    setLoadingMore(false);
    fetchPublicPandas({
      q: debouncedQuery,
      life_status: lifeStatus,
      institution,
      country,
      gender,
      sort,
      page: 1,
      page_size: PAGE_SIZE,
    }, signal)
      .then((response) => {
        if (signal.aborted) return;
        setItems(response.items);
        setTotal(response.total);
        setPage(1);
      })
      .catch((failure: unknown) => {
        if (signal.aborted) return;
        setError(failure instanceof PublicApiError && failure.status === 0
          ? failure.message
          : '暂时无法加载熊猫名录，请稍后重试。');
        setItems([]);
        setTotal(0);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => request.controller.abort();
  }, [debouncedQuery, lifeStatus, institution, country, gender, sort, retryToken]);

  const loadMore = async () => {
    const request = listingRequest.current;
    if (!request || loading || request.paging || items.length >= total) return;
    const { signal } = request.controller;
    if (signal.aborted) return;
    request.paging = true;
    const nextPage = page + 1;
    setLoadingMore(true);
    setLoadMoreError('');
    try {
      const response = await fetchPublicPandas({
        q: debouncedQuery,
        life_status: lifeStatus,
        institution,
        country,
        gender,
        sort,
        page: nextPage,
        page_size: PAGE_SIZE,
      }, signal);
      if (signal.aborted) return;
      setItems((current) => {
        const currentIds = new Set(current.map((item) => item.legacy_panda_id));
        return [...current, ...response.items.filter((item) => !currentIds.has(item.legacy_panda_id))];
      });
      setPage(nextPage);
      setTotal(response.total);
    } catch {
      if (!signal.aborted) setLoadMoreError('加载更多失败，请重试。');
    } finally {
      request.paging = false;
      if (!signal.aborted) setLoadingMore(false);
    }
  };

  const countryOptions = filters?.countries ?? [];
  const countrySelectOptions = country && !countryOptions.some((entry) => entry.name === country)
    ? [{ name: country, count: 0 }, ...countryOptions]
    : countryOptions;
  const baseInstitutionOptions = filters?.institutions ?? [];
  const institutionOptions = institution && !baseInstitutionOptions.some((entry) => entry.name === institution)
    ? [{ name: institution, count: 0 }, ...baseInstitutionOptions]
    : baseInstitutionOptions;

  return (
    <div className="pw-home">
      <section className="pw-hero">
        <PublicHeroCarousel />
        <p className="pw-eyebrow">熊猫万象 · PANDA ATLAS</p>
        <h1 className="pw-hero-title">认识每一只大熊猫</h1>
        <p className="pw-hero-sub">让生命被了解，让守护被看见 · 查家族、看足迹与近况。</p>
        <form
          className="pw-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            setDebouncedQuery(query.trim());
          }}
        >
          <Search size={19} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索名字、别名或谱系号"
            aria-label="搜索熊猫名字、别名或谱系号"
            maxLength={64}
          />
          <button type="submit">搜索</button>
        </form>
        <div className="pw-hero-stats">
          <span>共 {filters?.total ?? total} 只熊猫</span>
          {filters && <span>已收录亲缘关系 {filters.pandas_with_kinship} 只</span>}
          {countryOptions.length > 0 ? (
            <div className="pw-country-strip" role="group" aria-label="按国家或地区筛选">
              <button
                type="button"
                className={country === '' ? 'pw-country-pill pw-country-pill-active' : 'pw-country-pill'}
                aria-pressed={country === ''}
                onClick={() => setCountry('')}
              >
                全部地区
              </button>
              {countryOptions.map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  className={country === entry.name ? 'pw-country-pill pw-country-pill-active' : 'pw-country-pill'}
                  aria-pressed={country === entry.name}
                  onClick={() => setCountry(entry.name)}
                >
                  {entry.name} {entry.count}
                </button>
              ))}
            </div>
          ) : (
            <span className="pw-country-tag" title={filters?.country_note ?? '国家维度暂无已解析的收录地点'}>
              国家视图 · 待数据接入
            </span>
          )}
        </div>
      </section>

      <section className="pw-browse" id="all-pandas" aria-label="熊猫名录">
        <div className="pw-filter-rail">
          <div className="pw-pills" role="group" aria-label="生命状态筛选">
            {([
              ['all', '全部'],
              ['living', '在世'],
              ['deceased', '已故'],
              ['unknown', '状态待考'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={lifeStatus === value ? 'pw-pill pw-pill-active' : 'pw-pill'}
                aria-pressed={lifeStatus === value}
                onClick={() => setLifeStatus(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="pw-selects">
            {countryOptions.length > 0 && (
              <label className="pw-select">
                <span className="pw-sr-only">按国家或地区筛选</span>
                <select value={country} onChange={(event) => setCountry(event.target.value)}>
                  <option value="">全部国家 / 地区</option>
                  {countrySelectOptions.map((entry) => (
                    <option key={entry.name} value={entry.name}>
                      {entry.name}（{entry.count}）
                    </option>
                  ))}
                </select>
                <ChevronDown size={15} aria-hidden="true" />
              </label>
            )}
            <label className="pw-select">
              <span className="pw-sr-only">按机构筛选</span>
              <select value={institution} onChange={(event) => setInstitution(event.target.value)}>
                <option value="">全部机构 / 地点</option>
                {institutionOptions.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.name}（{entry.count}）
                  </option>
                ))}
              </select>
              <ChevronDown size={15} aria-hidden="true" />
            </label>
            <label className="pw-select">
              <span className="pw-sr-only">按性别筛选</span>
              <select value={gender} onChange={(event) => setGender(event.target.value)}>
                {SEX_OPTIONS.map((option) => (
                  <option key={option.value || 'all'} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} aria-hidden="true" />
            </label>
            <label className="pw-select">
              <span className="pw-sr-only">排序方式</span>
              <select
                value={sort}
                onChange={(event) => setSort(event.target.value as typeof sort)}
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} aria-hidden="true" />
            </label>
          </div>
        </div>

        <div className="pw-result-note" role="status">
          {loading ? '正在整理名录…' : `找到 ${total} 只熊猫`}
          {debouncedQuery && !loading && <span> · 关键词「{debouncedQuery}」</span>}
          {institution && !loading && <span> · 机构「{institution}」</span>}
          {country && !loading && <span> · 地区「{country}」</span>}
        </div>

        {error && (
          <div className="pw-state pw-state-error" role="alert">
            <p>{error}</p>
            <button type="button" className="pw-outline-button" onClick={() => setRetryToken((value) => value + 1)}>
              <RefreshCw size={14} /> 重试
            </button>
          </div>
        )}

        {loading && (
          <div className="pw-card-grid">
            {Array.from({ length: 12 }, (_, index) => <CardSkeleton key={index} />)}
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="pw-state">
            <Sprout size={26} strokeWidth={1.4} />
            <p>没有找到符合条件的熊猫。</p>
            <p className="pw-muted">试试更换关键词或放宽筛选条件。</p>
          </div>
        )}

        {!loading && !error && items.length > 0 && (
          <>
            <div className="pw-card-grid">
              {items.map((card) => <PandaCard key={card.id} card={card} />)}
            </div>
            <div className="pw-load-more">
              {loadMoreError && <p role="status">{loadMoreError}</p>}
              {items.length < total ? (
                <button type="button" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? '正在加载…' : loadMoreError ? '重试加载更多' : `加载更多（还有 ${total - items.length} 只）`}
                </button>
              ) : (
                <p className="pw-muted">向下滚动，认识更多熊猫 —— 本页已展示全部结果。</p>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
};
