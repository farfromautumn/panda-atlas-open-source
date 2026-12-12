import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  Landmark,
  MapPin,
  Mountain,
  RefreshCw,
  Search,
  Sprout,
  Trees,
  Users,
  X,
} from 'lucide-react';
import {
  fetchPublicHomes,
  publicMediaUrl,
  type PublicHomesCounty,
  type PublicHomesHabitat,
  type PublicHomesInstitution,
  type PublicHomePandaRef,
  type PublicHomesResponse,
  type PublicHomesTab,
} from './publicApi';

type RegionTab = PublicHomesTab;
type DrawerState =
  | { kind: 'county'; county: PublicHomesCounty }
  | { kind: 'habitat'; habitat: PublicHomesHabitat }
  | null;

type Entry =
  | { kind: 'institution'; key: string; data: PublicHomesInstitution }
  | { kind: 'county'; key: string; data: PublicHomesCounty }
  | { kind: 'habitat'; key: string; data: PublicHomesHabitat };

const CATEGORY_TABS: Array<{ key: RegionTab; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'institution', label: '园所基地' },
  { key: 'county', label: '熊猫村县' },
  { key: 'habitat', label: '山系与保护区' },
];

const Cover: React.FC<{
  url: string | null;
  alt: string;
  kind: Entry['kind'];
  className?: string;
}> = ({ url, alt, kind, className }) => {
  const [broken, setBroken] = useState(false);
  const show = Boolean(url) && !broken;
  const Icon = kind === 'county' ? Landmark : kind === 'habitat' ? Mountain : Sprout;
  return (
    <div className={`hm-cover ${className ?? ''}`.trim()}>
      {show ? (
        <img
          src={publicMediaUrl(url as string)}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
        />
      ) : (
        <div className="hm-cover-fallback" aria-hidden="true">
          <Icon size={26} strokeWidth={1.4} />
          <span>{kind === 'county' ? '暂无授权村县照片' : kind === 'habitat' ? '暂无授权山系照片' : '暂无授权封面'}</span>
        </div>
      )}
    </div>
  );
};

const PandaChips: React.FC<{ pandas: PublicHomePandaRef[]; emptyNote?: string }> = ({
  pandas,
  emptyNote = '暂无已审核个体记录',
}) => {
  if (pandas.length === 0) return <p className="hm-muted-note">{emptyNote}</p>;
  return (
    <div className="hm-panda-chips">
      {pandas.map((panda, index) => {
        const href = panda.legacy_panda_id
          ? `#/panda/${encodeURIComponent(panda.legacy_panda_id)}`
          : null;
        const content = (
          <>
            <span className="hm-panda-avatar" aria-hidden="true">
              {panda.photo_url ? (
                <img src={publicMediaUrl(panda.photo_url)} alt="" loading="lazy" decoding="async" />
              ) : (
                panda.name.trim().slice(0, 1) || '熊'
              )}
            </span>
            <span>{panda.name}</span>
          </>
        );
        return href ? (
          <a key={`${panda.legacy_panda_id}-${index}`} className="hm-panda-chip" href={href}>
            {content}
          </a>
        ) : (
          <span key={`${panda.name}-${index}`} className="hm-panda-chip">
            {content}
          </span>
        );
      })}
    </div>
  );
};

const InstitutionCard: React.FC<{ item: PublicHomesInstitution }> = ({ item }) => {
  const place = item.province && item.province !== '其他地区'
    ? item.province
    : [item.country].filter(Boolean).join(' · ');
  const meta = [place || '地点待考', `现居 ${item.living_count} 只`].join(' · ');
  return (
    <article className="hm-card">
      <Cover url={item.cover_url} alt={`${item.name} 的封面照片`} kind="institution" />
      <div className="hm-card-body">
        <span className="hm-tag hm-tag-captive">{item.category || '园所基地'}</span>
        <h2 className="hm-card-name">{item.name}</h2>
        <p className="hm-card-meta">
          <MapPin size={13} aria-hidden="true" />
          <span>{meta}</span>
        </p>
        {item.samples.length > 0 && (
          <div className="hm-card-avatars" aria-hidden="true">
            {item.samples.map((panda) => (
              <span key={`${panda.legacy_panda_id ?? panda.name}`} className="hm-mini-avatar">
                {panda.photo_url ? (
                  <img src={publicMediaUrl(panda.photo_url)} alt="" loading="lazy" decoding="async" />
                ) : (
                  panda.name.trim().slice(0, 1) || '熊'
                )}
              </span>
            ))}
          </div>
        )}
        <div className="hm-card-actions">
          <a
            className="hm-card-link"
            href={`#/?institution=${encodeURIComponent(item.name)}`}
          >
            看该园熊猫 <ArrowRight size={13} aria-hidden="true" />
          </a>
          {item.official_url && (
            <a
              className="hm-card-link hm-card-link-quiet"
              href={item.official_url}
              target="_blank"
              rel="noopener noreferrer"
            >
              机构官网
            </a>
          )}
        </div>
      </div>
    </article>
  );
};

const CountyCard: React.FC<{ county: PublicHomesCounty; onOpen: () => void }> = ({
  county,
  onOpen,
}) => {
  const meta = [
    county.province || '地区待考',
    county.forester_count > 0
      ? `${county.forester_count} 位护林档案`
      : county.description || `已审核档案提及 ${county.panda_count} 只`,
  ].join(' · ');
  return (
    <button type="button" className="hm-card hm-card-button" onClick={onOpen}>
      <Cover url={county.cover_url} alt={`${county.name} 的村县照片`} kind="county" />
      <span className="hm-card-body">
        <span className="hm-tag hm-tag-county">
          熊猫村县{county.village_count > 0 ? ` · ${county.village_count} 村` : ''}
        </span>
        <span className="hm-card-name">{county.name}</span>
        <span className="hm-card-meta">
          <MapPin size={13} aria-hidden="true" />
          <span>{meta}</span>
        </span>
        <span className="hm-card-cta">走进这个熊猫村县 →</span>
      </span>
    </button>
  );
};

const HabitatCard: React.FC<{ habitat: PublicHomesHabitat; onOpen: () => void }> = ({
  habitat,
  onOpen,
}) => {
  const isReserve = /保护区|国家公园/.test(`${habitat.category}${habitat.name}`);
  const meta = [
    habitat.region || '山系待考',
    `已审核档案提及 ${habitat.mentions} 只`,
  ].join(' · ');
  return (
    <button type="button" className="hm-card hm-card-button" onClick={onOpen}>
      <Cover url={habitat.cover_url} alt={`${habitat.name} 的山系照片`} kind="habitat" />
      <span className="hm-card-body">
        <span className="hm-tag hm-tag-habitat">
          {isReserve ? '自然保护区 · 野生栖息地' : '分布山系 · 野生栖息地'}
        </span>
        <span className="hm-card-name">{habitat.name}</span>
        <span className="hm-card-meta">
          <MapPin size={13} aria-hidden="true" />
          <span>{meta}</span>
        </span>
        <span className="hm-card-cta">查看野生栖息地档案 →</span>
      </span>
    </button>
  );
};

const CardSkeleton: React.FC = () => (
  <div className="hm-card hm-skeleton-card" aria-hidden="true">
    <div className="hm-cover pw-skeleton" />
    <div className="hm-card-body">
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '40%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '68%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '52%' }} />
    </div>
  </div>
);

export const PublicHomesPage: React.FC<{ initialTab?: PublicHomesTab }> = ({ initialTab }) => {
  const [payload, setPayload] = useState<PublicHomesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [tab, setTab] = useState<RegionTab>(initialTab ?? 'all');
  const [region, setRegion] = useState('全部');
  const [keyword, setKeyword] = useState('');
  const [debounced, setDebounced] = useState('');
  const [drawer, setDrawer] = useState<DrawerState>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchPublicHomes(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setPayload(response);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPayload(null);
        setError('暂时无法加载熊猫家园名录，请稍后重试。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [retryToken]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(keyword.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawer(null);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [drawer]);

  const institutions = payload?.institutions ?? [];
  const counties = payload?.counties ?? [];
  const habitats = payload?.habitats ?? [];

  const regionOptions = useMemo(() => {
    const counts = new Map<string, number>();
    const add = (value: string) => {
      if (!value) return;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    };
    institutions.forEach((item) => add(item.province));
    counties.forEach((item) => add(item.province));
    habitats.forEach((item) => add(item.region));
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
      .slice(0, 12)
      .map(([name]) => name);
  }, [institutions, counties, habitats]);

  const entries = useMemo<Entry[]>(() => {
    const list: Entry[] = [];
    if (tab === 'all' || tab === 'institution') {
      institutions.forEach((item) => list.push({ kind: 'institution', key: `i-${item.name}`, data: item }));
    }
    if (tab === 'all' || tab === 'county') {
      counties.forEach((item) => list.push({ kind: 'county', key: `c-${item.name}`, data: item }));
    }
    if (tab === 'all' || tab === 'habitat') {
      habitats.forEach((item) => list.push({ kind: 'habitat', key: `h-${item.name}`, data: item }));
    }
    const needle = debounced.toLowerCase();
    return list.filter((entry) => {
      const data = entry.data;
      const entryRegion = entry.kind === 'habitat' ? entry.data.region : entry.data.province;
      if (region !== '全部' && entryRegion !== region) return false;
      if (!needle) return true;
      const haystack = [
        data.name,
        entryRegion,
        'category' in data ? data.category : '',
        'description' in data ? data.description : '',
        'summary' in data ? data.summary : '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [tab, institutions, counties, habitats, region, debounced]);

  const counts = {
    all: institutions.length + counties.length + habitats.length,
    institution: institutions.length,
    county: counties.length,
    habitat: habitats.length,
  };

  const closeDrawer = () => setDrawer(null);

  return (
    <div className="hm-page">
      <header className="hm-head">
        <p className="pw-eyebrow">熊猫万象 · PANDA ATLAS</p>
        <h1 className="pw-page-title">熊猫家园</h1>
        <p className="pw-page-sub">
          从繁育基地到山林村落，探索大熊猫生活的地方。圈养场所与野生栖息地分栏标记，不混同统计。
        </p>
        <p className="hm-summary">
          <span>{counts.institution} 家园所基地</span>
          <span>{counts.county} 个熊猫村县</span>
          <span>{counts.habitat} 处山系与保护区</span>
        </p>
      </header>

      <div className="hm-toolbar">
        <div className="hm-tabs" role="tablist" aria-label="熊猫家园分类">
          {CATEGORY_TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={tab === item.key ? 'hm-tab hm-tab-active' : 'hm-tab'}
              onClick={() => setTab(item.key)}
            >
              {item.label}
              <em>{counts[item.key]}</em>
            </button>
          ))}
        </div>

        <div className="hm-filters">
          <span className="hm-filter-label">按地区浏览</span>
          <div className="hm-region" role="group" aria-label="按地区筛选">
            <button
              type="button"
              className={region === '全部' ? 'hm-region-pill hm-region-pill-active' : 'hm-region-pill'}
              aria-pressed={region === '全部'}
              onClick={() => setRegion('全部')}
            >
              全部地区
            </button>
            {regionOptions.map((name) => (
              <button
                key={name}
                type="button"
                className={region === name ? 'hm-region-pill hm-region-pill-active' : 'hm-region-pill'}
                aria-pressed={region === name}
                onClick={() => setRegion(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <label className="hm-search">
            <Search size={15} aria-hidden="true" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索家园、村县或山系"
              aria-label="搜索家园、村县或山系"
              maxLength={40}
            />
          </label>
        </div>
      </div>

      {loading && (
        <div className="hm-grid" aria-busy="true">
          {Array.from({ length: 6 }, (_, index) => <CardSkeleton key={index} />)}
        </div>
      )}

      {!loading && error && (
        <div className="pw-state pw-state-error" role="alert">
          <p>{error}</p>
          <button type="button" className="pw-outline-button" onClick={() => setRetryToken((value) => value + 1)}>
            <RefreshCw size={14} aria-hidden="true" /> 重试
          </button>
        </div>
      )}

      {!loading && !error && counts.all === 0 && (
        <div className="pw-state">
          <Trees size={26} strokeWidth={1.4} aria-hidden="true" />
          <p>暂无可公开的熊猫家园档案。</p>
          <p className="pw-muted">已审核的园所、村县与栖息地会在通过机构审核后出现在这里。</p>
        </div>
      )}

      {!loading && !error && counts.all > 0 && entries.length === 0 && (
        <div className="pw-state">
          <Sprout size={26} strokeWidth={1.4} aria-hidden="true" />
          <p>没有找到符合条件的地点。</p>
          <p className="pw-muted">试试切换分类或地区，或清空搜索关键词。</p>
        </div>
      )}

      {!loading && !error && entries.length > 0 && (
        <div className="hm-grid">
          {entries.map((entry) => {
            if (entry.kind === 'institution') {
              return <InstitutionCard key={entry.key} item={entry.data} />;
            }
            if (entry.kind === 'county') {
              return (
                <CountyCard
                  key={entry.key}
                  county={entry.data}
                  onOpen={() => setDrawer({ kind: 'county', county: entry.data })}
                />
              );
            }
            return (
              <HabitatCard
                key={entry.key}
                habitat={entry.data}
                onOpen={() => setDrawer({ kind: 'habitat', habitat: entry.data })}
              />
            );
          })}
        </div>
      )}

      {drawer && (
        <div className="hm-drawer-backdrop" role="presentation" onClick={closeDrawer}>
          <aside
            className="hm-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="hm-drawer-title"
            onClick={(event) => event.stopPropagation()}
          >
            {drawer.kind === 'county' ? (
              <>
                <header className="hm-drawer-head">
                  <div>
                    <span className="hm-tag hm-tag-county">熊猫村县 · 地方档案</span>
                    <h2 id="hm-drawer-title">{drawer.county.name}</h2>
                    <p>
                      {[drawer.county.province, drawer.county.village_count > 0
                        ? `${drawer.county.village_count} 个村落`
                        : null].filter(Boolean).join(' · ') || '地区信息待考'}
                    </p>
                  </div>
                  <button type="button" className="hm-drawer-close" aria-label="关闭村县档案" onClick={closeDrawer}>
                    <X size={16} aria-hidden="true" />
                  </button>
                </header>

                <div className="hm-drawer-body">
                  <Cover url={drawer.county.cover_url} alt={`${drawer.county.name} 的村县照片`} kind="county" className="hm-drawer-cover" />

                  {drawer.county.sections.length > 0 ? (
                    <div className="hm-story-sections">
                      {drawer.county.sections.map((section) => (
                        <article key={section.key} className="hm-story-block">
                          <h3>{section.title}</h3>
                          <p>{section.body}</p>
                        </article>
                      ))}
                    </div>
                  ) : (
                    <p className="hm-drawer-lead">
                      {drawer.county.description || '该村县的故事档案仍在按机构授权范围补齐，当前仅展示已审核的地点与个体记录。'}
                    </p>
                  )}

                  {drawer.county.villages.length > 0 && (
                    <section className="hm-drawer-block">
                      <h3>相连村落</h3>
                      <div className="hm-village-chips">
                        {drawer.county.villages.map((village) => (
                          <span key={village.name} className="hm-village-chip">
                            {village.name}
                            {village.tag ? <em>{village.tag}</em> : null}
                          </span>
                        ))}
                      </div>
                    </section>
                  )}

                  <section className="hm-drawer-block">
                    <h3>已收录个体</h3>
                    <PandaChips pandas={drawer.county.samples} />
                  </section>

                  <div className="hm-drawer-actions">
                    <a className="hm-drawer-primary" href={`#/?q=${encodeURIComponent(drawer.county.name)}`}>
                      看该县熊猫 <ArrowRight size={13} aria-hidden="true" />
                    </a>
                    <a className="hm-drawer-secondary" href="#/guardians">
                      <Users size={13} aria-hidden="true" /> 了解守护者
                    </a>
                  </div>
                </div>
              </>
            ) : (
              <>
                <header className="hm-drawer-head">
                  <div>
                    <span className="hm-tag hm-tag-habitat">
                      {/保护区|国家公园/.test(`${drawer.habitat.category}${drawer.habitat.name}`)
                        ? '自然保护区 · 野生栖息地'
                        : '分布山系 · 野生栖息地'}
                    </span>
                    <h2 id="hm-drawer-title">{drawer.habitat.name}</h2>
                    <p>
                      {[drawer.habitat.region, `已审核档案提及 ${drawer.habitat.mentions} 只`]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <button type="button" className="hm-drawer-close" aria-label="关闭栖息地档案" onClick={closeDrawer}>
                    <X size={16} aria-hidden="true" />
                  </button>
                </header>

                <div className="hm-drawer-body">
                  <Cover url={drawer.habitat.cover_url} alt={`${drawer.habitat.name} 的山系照片`} kind="habitat" className="hm-drawer-cover" />

                  <section className="hm-drawer-block">
                    <h3>分布说明</h3>
                    <p className="hm-drawer-lead">
                      {drawer.habitat.summary || '该山系或保护区的分布说明仅引用已审核档案中的地点原文，未补写未核实内容。'}
                    </p>
                  </section>

                  {drawer.habitat.counties.length > 0 && (
                    <section className="hm-drawer-block">
                      <h3>相连村县</h3>
                      <div className="hm-village-chips">
                        {drawer.habitat.counties.map((countyName) => (
                          <span key={countyName} className="hm-village-chip">
                            {countyName}
                          </span>
                        ))}
                      </div>
                    </section>
                  )}

                  <section className="hm-drawer-block">
                    <h3>档案中提及的个体</h3>
                    <PandaChips pandas={drawer.habitat.samples} emptyNote="暂无可公开的个体记录" />
                  </section>

                  <div className="hm-drawer-actions">
                    <a className="hm-drawer-primary" href="#/guardians">
                      <Users size={13} aria-hidden="true" /> 了解巡护者
                    </a>
                    <a className="hm-drawer-secondary" href="#/homes">
                      <Mountain size={13} aria-hidden="true" /> 返回熊猫家园
                    </a>
                  </div>
                </div>
              </>
            )}
          </aside>
        </div>
      )}

      <p className="hm-foot-note">
        <Building2 size={13} aria-hidden="true" />
        圈养场所与野生栖息地分栏标记，统计口径互不混同。
      </p>
    </div>
  );
};
