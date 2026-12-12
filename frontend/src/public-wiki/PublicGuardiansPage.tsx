import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CircleAlert,
  HeartHandshake,
  Leaf,
  RefreshCw,
  ShieldCheck,
  Sprout,
  Trees,
  Users,
  X,
} from 'lucide-react';
import {
  fetchPublicGuardians,
  publicMediaUrl,
  type PublicGuardianItem,
  type PublicGuardianRole,
  type PublicGuardiansResponse,
} from './publicApi';

type RoleFilter = 'all' | PublicGuardianRole;

const PAGE_SIZE = 24;

const ROLE_META: Record<
  PublicGuardianRole,
  { label: string; title: string; subtitle: string; tagClass: string }
> = {
  forester: {
    label: '山林巡护',
    title: '山林巡护',
    subtitle: '守护野生栖息地 · 真实林农与护林员档案',
    tagClass: 'gd-tag-forest',
  },
  keeper: {
    label: '熊猫饲养',
    title: '熊猫饲养',
    subtitle: '记录每一天的成长 · 原库奶爸奶妈与饲养员群像',
    tagClass: 'gd-tag-keeper',
  },
  organization: {
    label: '公益同行',
    title: '公益同行',
    subtitle: '连接社区与自然 · 本地志愿服务与自然保护团队',
    tagClass: 'gd-tag-org',
  },
};

const ROLE_ORDER: PublicGuardianRole[] = ['forester', 'keeper', 'organization'];

const ROLE_ICON: Record<PublicGuardianRole, React.ComponentType<{ size?: number; strokeWidth?: number }>> = {
  forester: Trees,
  keeper: Sprout,
  organization: HeartHandshake,
};

const GuardianPhoto: React.FC<{
  url: string | null;
  name: string;
  role: PublicGuardianRole;
  className?: string;
}> = ({ url, name, role, className }) => {
  const [broken, setBroken] = useState(false);
  const show = Boolean(url) && !broken;
  const Icon = ROLE_ICON[role];
  return (
    <div className={`gd-photo ${className ?? ''}`.trim()}>
      {show ? (
        <img
          src={publicMediaUrl(url as string)}
          alt={`${name} 的照片`}
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
        />
      ) : (
        <div className={`gd-photo-fallback gd-fallback-${role}`} aria-hidden="true">
          <Icon size={24} strokeWidth={1.4} />
          <span>{name.trim().slice(0, 1) || '守'}</span>
        </div>
      )}
    </div>
  );
};

const GuardianCard: React.FC<{ item: PublicGuardianItem; onOpen: () => void }> = ({
  item,
  onOpen,
}) => {
  const meta = ROLE_META[item.role];
  const content = (
    <>
      <span className="gd-card-media">
        <GuardianPhoto url={item.photos[0] ?? null} name={item.name} role={item.role} />
        <span className={`gd-role-badge ${meta.tagClass}`}>{item.role_label || meta.label}</span>
      </span>
      <span className="gd-card-body">
        {item.woodland_label && (
          <span className="gd-card-place">
            <Trees size={12} aria-hidden="true" />
            {item.woodland_label}
          </span>
        )}
        {!item.woodland_label && item.region && (
          <span className="gd-card-place">
            <Users size={12} aria-hidden="true" />
            {item.region}
          </span>
        )}
        <span className="gd-card-name">{item.name}</span>
        <span className="gd-card-excerpt">{item.excerpt || '这位守护者的故事仍在整理中。'}</span>
        <span className="gd-card-cta">
          {item.role === 'keeper' && item.panda_id ? '打开熊猫档案' : '阅读完整故事'}
          <ArrowRight size={12} aria-hidden="true" />
        </span>
      </span>
    </>
  );

  if (item.role === 'keeper' && item.panda_id) {
    return (
      <a className="gd-card" href={`#/panda/${encodeURIComponent(item.panda_id)}#sec-people`}>
        {content}
      </a>
    );
  }
  return (
    <button type="button" className="gd-card" onClick={onOpen}>
      {content}
    </button>
  );
};

const GuardianCardSkeleton: React.FC = () => (
  <div className="gd-card gd-skeleton-card" aria-hidden="true">
    <div className="gd-card-media pw-skeleton" />
    <div className="gd-card-body">
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '46%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '72%' }} />
      <div className="pw-skeleton pw-skeleton-line" style={{ width: '88%' }} />
    </div>
  </div>
);

function storyParagraphs(story: string): string[] {
  return story
    .split(/\n{2,}|\r\n\r\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export const PublicGuardiansPage: React.FC = () => {
  const [payload, setPayload] = useState<PublicGuardiansResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [filter, setFilter] = useState<RoleFilter>('all');
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [reader, setReader] = useState<PublicGuardianItem | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchPublicGuardians(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setPayload(response);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPayload(null);
        setError('暂时无法加载熊猫守护者档案，请稍后重试。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [retryToken]);

  useEffect(() => {
    setVisible(PAGE_SIZE);
  }, [filter]);

  useEffect(() => {
    if (!reader) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setReader(null);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [reader]);

  const items = payload?.items ?? [];
  const counts = useMemo(() => {
    const fallback = { forester: 0, keeper: 0, organization: 0 };
    items.forEach((item) => {
      fallback[item.role] += 1;
    });
    return {
      forester: payload?.summary?.forester ?? fallback.forester,
      keeper: payload?.summary?.keeper ?? fallback.keeper,
      organization: payload?.summary?.organization ?? fallback.organization,
    };
  }, [items, payload]);

  const filtered = useMemo(
    () => (filter === 'all' ? items : items.filter((item) => item.role === filter)),
    [items, filter],
  );
  const shown = filtered.slice(0, visible);

  const pillarPhoto = (role: PublicGuardianRole): string | null => {
    const own = items.find((item) => item.role === role && item.photos.length > 0);
    if (own) return own.photos[0];
    const any = items.find((item) => item.photos.length > 0);
    return any ? any.photos[0] : null;
  };

  const pickRole = (role: PublicGuardianRole) => {
    setFilter((current) => (current === role ? 'all' : role));
    document.getElementById('gd-stories')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="gd-page">
      <section className="gd-hero">
        <p className="gd-eyebrow">BEHIND THE PANDAS · 熊猫守护者</p>
        <h1 className="gd-hero-title">在熊猫背后，有这样一群人。</h1>
        <p className="gd-hero-sub">
          让生命被了解，让守护被看见 · 他们走进山林、照顾熊猫、记录生态变化，也守护着熊猫世代生活的家园。
        </p>
      </section>

      <section className="gd-pillars" aria-label="守护者群体">
        {ROLE_ORDER.map((role) => {
          const meta = ROLE_META[role];
          const photo = pillarPhoto(role);
          const active = filter === role;
          return (
            <button
              key={role}
              type="button"
              className={active ? 'gd-pillar gd-pillar-active' : 'gd-pillar'}
              aria-pressed={active}
              onClick={() => pickRole(role)}
            >
              <span className="gd-pillar-media">
                <GuardianPhoto url={photo} name={meta.title} role={role} />
                <span className={`gd-role-badge ${meta.tagClass}`}>{meta.label}</span>
              </span>
              <span className="gd-pillar-body">
                <strong>{meta.title}</strong>
                <span>{meta.subtitle}</span>
                <em>{counts[role]} 位档案</em>
              </span>
            </button>
          );
        })}
      </section>

      <section className="gd-stories" id="gd-stories" aria-labelledby="gd-stories-title">
        <div className="gd-stories-head">
          <div>
            <p className="gd-kicker">STORIES OF THE GUARDIANS</p>
            <h2 id="gd-stories-title">守护者的故事</h2>
          </div>
          <span className="gd-stories-count">
            <ShieldCheck size={13} aria-hidden="true" />
            共 {filtered.length} 位
          </span>
        </div>

        <div className="gd-filters" role="group" aria-label="按守护方式筛选">
          <button
            type="button"
            className={filter === 'all' ? 'gd-filter gd-filter-active' : 'gd-filter'}
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            全部
          </button>
          {ROLE_ORDER.map((role) => (
            <button
              key={role}
              type="button"
              className={filter === role ? 'gd-filter gd-filter-active' : 'gd-filter'}
              aria-pressed={filter === role}
              onClick={() => setFilter(role)}
            >
              {ROLE_META[role].label}
            </button>
          ))}
        </div>

        {loading && (
          <div className="gd-grid" aria-busy="true">
            {Array.from({ length: 6 }, (_, index) => <GuardianCardSkeleton key={index} />)}
          </div>
        )}

        {!loading && error && (
          <div className="pw-state pw-state-error" role="alert">
            <CircleAlert size={20} aria-hidden="true" />
            <p>{error}</p>
            <button type="button" className="pw-outline-button" onClick={() => setRetryToken((value) => value + 1)}>
              <RefreshCw size={14} aria-hidden="true" /> 重试
            </button>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="pw-state">
            <Leaf size={26} strokeWidth={1.4} aria-hidden="true" />
            <p>守护者档案正在按机构授权范围接入。</p>
            <p className="pw-muted">护林员、饲养员与公益团队的公开档案审核通过后会在这里出现。</p>
          </div>
        )}

        {!loading && !error && items.length > 0 && shown.length === 0 && (
          <div className="pw-state">
            <Sprout size={26} strokeWidth={1.4} aria-hidden="true" />
            <p>该分类暂时没有可公开的守护者档案。</p>
            <p className="pw-muted">试试切换到「全部」，或稍后再来查看。</p>
          </div>
        )}

        {!loading && !error && shown.length > 0 && (
          <>
            <div className="gd-grid">
              {shown.map((item) => (
                <GuardianCard
                  key={item.id}
                  item={item}
                  onOpen={() => setReader(item)}
                />
              ))}
            </div>
            {visible < filtered.length && (
              <div className="gd-more">
                <button type="button" onClick={() => setVisible((value) => value + PAGE_SIZE)}>
                  加载更多（还有 {filtered.length - visible} 位）
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {reader && (
        <div className="gd-drawer-backdrop" role="presentation" onClick={() => setReader(null)}>
          <aside
            className="gd-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="gd-reader-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="gd-drawer-head">
              <div>
                <span className={`gd-role-badge ${ROLE_META[reader.role].tagClass}`}>
                  {reader.role_label || ROLE_META[reader.role].label}
                </span>
                <h2 id="gd-reader-title">{reader.name}</h2>
                <p>{reader.region || reader.organization || '所在地区待考'}</p>
              </div>
              <button
                type="button"
                className="gd-drawer-close"
                aria-label="关闭故事"
                onClick={() => setReader(null)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>

            <div className="gd-drawer-body">
              {reader.photos.length > 1 ? (
                <div className="gd-drawer-gallery">
                  {reader.photos.slice(0, 6).map((photo, index) => (
                    <GuardianPhoto
                      key={`${photo}-${index}`}
                      url={photo}
                      name={`${reader.name} 的照片 ${index + 1}`}
                      role={reader.role}
                      className="gd-drawer-photo"
                    />
                  ))}
                </div>
              ) : (
                <GuardianPhoto
                  url={reader.photos[0] ?? null}
                  name={reader.name}
                  role={reader.role}
                  className="gd-drawer-photo gd-drawer-photo-single"
                />
              )}

              <div className="gd-drawer-story">
                {(storyParagraphs(reader.story).length > 0
                  ? storyParagraphs(reader.story)
                  : ['这位守护者的完整故事仍在按机构授权范围整理，当前仅公开已核实的身份与地区信息。']
                ).map((paragraph, index) => (
                  <p key={index}>{paragraph}</p>
                ))}
              </div>

              {reader.meta.length > 0 && (
                <dl className="gd-drawer-meta">
                  {reader.meta.map((entry) => (
                    <div key={`${entry.label}-${entry.value}`}>
                      <dt>{entry.label}</dt>
                      <dd>{entry.value}</dd>
                    </div>
                  ))}
                </dl>
              )}

              <div className="gd-drawer-actions">
                {reader.panda_id ? (
                  <a
                    className="gd-drawer-primary"
                    href={`#/panda/${encodeURIComponent(reader.panda_id)}#sec-people`}
                  >
                    查看守护的熊猫{reader.panda_name ? ` · ${reader.panda_name}` : ''}
                    <ArrowRight size={13} aria-hidden="true" />
                  </a>
                ) : (
                  <a className="gd-drawer-primary" href="#/homes">
                    走进熊猫家园 <ArrowRight size={13} aria-hidden="true" />
                  </a>
                )}
                <button type="button" className="gd-drawer-secondary" onClick={() => setReader(null)}>
                  返回故事墙
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
};
