import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, MapPin, Sparkles } from 'lucide-react';
import pandaCoverImg from '../assets/panda-cover-c-snow.svg';
import { getApiBaseUrl } from '../services/config';
import './heroCarousel.css';

export interface HeroSlide {
  kind: 'default' | 'birthday' | 'custom';
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  image_url: string | null;
  link_url: string | null;
  legacy_panda_id?: string;
  name?: string | null;
  studbook_id?: string | null;
  birth_date?: string | null;
  age_label?: string | null;
  display_location?: string | null;
  days_until?: number;
}

const AUTOPLAY_MS = 6500;
const DEFAULT_IMAGE_MARKER = '__default_snow__';

const DEFAULT_SLIDE: HeroSlide = {
  kind: 'default',
  id: 'default-snow-cover',
  badge: '雪地招牌 · 默认封面',
  title: '雪地熊猫 · 招牌封面',
  subtitle: '认识每一只大熊猫',
  image_url: DEFAULT_IMAGE_MARKER,
  link_url: null,
};

function resolveImage(slide: HeroSlide): string | null {
  if (slide.kind === 'default' || slide.image_url === DEFAULT_IMAGE_MARKER) {
    return pandaCoverImg;
  }
  if (!slide.image_url) return null;
  if (/^https?:\/\//i.test(slide.image_url)) return slide.image_url;
  return `${getApiBaseUrl()}${slide.image_url.startsWith('/') ? '' : '/'}${slide.image_url}`;
}

function isExternal(link: string | null | undefined): boolean {
  return Boolean(link && /^https?:\/\//i.test(link));
}

function slideAlt(slide: HeroSlide): string {
  if (slide.kind === 'default') return '一只大熊猫倚在覆雪的竹林岩石旁';
  if (slide.kind === 'birthday') return `${slide.name ?? slide.title} 的授权照片`;
  return `${slide.title} 主题图片`;
}

export const PublicHeroCarousel: React.FC = () => {
  const [slides, setSlides] = useState<HeroSlide[]>([DEFAULT_SLIDE]);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const containerRef = useRef<HTMLDivElement | null>(null);
  const total = slides.length;

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${getApiBaseUrl()}/api/v1/public/home-hero`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error('hero_unavailable'))))
      .then((payload: { slides?: HeroSlide[] }) => {
        if (controller.signal.aborted) return;
        const incoming = Array.isArray(payload.slides) ? payload.slides : [];
        const seen = new Set<string>();
        const merged: HeroSlide[] = [];
        for (const slide of incoming) {
          if (!slide || !slide.id || seen.has(slide.id)) continue;
          seen.add(slide.id);
          merged.push(slide);
        }
        if (!merged.some((slide) => slide.kind === 'default')) merged.unshift(DEFAULT_SLIDE);
        setSlides(merged);
        setIndex(0);
      })
      .catch(() => {
        /* Keep the fixed snow cover when the API is still warming up. */
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (index >= total) setIndex(0);
  }, [index, total]);

  const go = useCallback(
    (next: number) => {
      if (total < 1) return;
      setIndex(((next % total) + total) % total);
    },
    [total],
  );

  useEffect(() => {
    if (paused || reducedMotion || total < 2) return;
    const timer = window.setTimeout(() => go(index + 1), AUTOPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [go, index, paused, reducedMotion, total]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(index - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(index + 1);
    }
  };

  const pauseOnFocus = (event: React.FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.target as Node)) setPaused(true);
  };

  const resumeOnBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !event.currentTarget.contains(next)) setPaused(false);
  };

  const markBroken = (id: string) =>
    setBrokenImages((current) => (current[id] ? current : { ...current, [id]: true }));

  return (
    <div
      ref={containerRef}
      className={`pw-hc${paused ? ' is-paused' : ''}`}
      role="region"
      aria-roledescription="carousel"
      aria-label="首页精选轮播"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={pauseOnFocus}
      onBlur={resumeOnBlur}
    >
      <div className="pw-hc-stage">
        {slides.map((slide, slideIndex) => {
          const active = slideIndex === index;
          const source = resolveImage(slide);
          const broken = brokenImages[slide.id];
          const showImage = Boolean(source) && !broken;
          const external = isExternal(slide.link_url);
          const link = slide.link_url || null;
          const body = (
            <>
              {showImage ? (
                <img
                  className="pw-hc-image"
                  src={source as string}
                  alt={slideAlt(slide)}
                  loading="eager"
                  decoding="async"
                  draggable={false}
                  onError={() => markBroken(slide.id)}
                />
              ) : (
                <div className="pw-hc-fallback" aria-hidden="true">
                  <span className="pw-hc-fallback-mark">{slide.name ?? slide.title}</span>
                </div>
              )}
              {slide.kind !== 'default' && <div className="pw-hc-shade" aria-hidden="true" />}

              {slide.kind === 'default' ? (
                <span className="pw-hc-corner-badge">
                  <Sparkles size={12} aria-hidden="true" />
                  {slide.badge}
                </span>
              ) : (
                <div className="pw-hc-caption">
                  <span className={`pw-hc-badge pw-hc-badge-${slide.kind}`}>
                    {slide.kind === 'birthday' ? (slide.days_until === 0 ? '🎂' : '🎈') : <Sparkles size={12} aria-hidden="true" />}
                    {slide.badge}
                  </span>
                  <p className="pw-hc-title">
                    {slide.name ?? slide.title}
                    {slide.studbook_id && <span className="pw-hc-studbook">#{slide.studbook_id}</span>}
                  </p>
                  {slide.subtitle && (
                    <p className="pw-hc-subtitle">
                      {slide.kind === 'birthday' && slide.display_location && (
                        <MapPin size={12} aria-hidden="true" />
                      )}
                      {slide.subtitle}
                    </p>
                  )}
                  {link && (
                    <span className="pw-hc-cta">
                      {slide.kind === 'birthday' ? '查看档案' : '了解详情'}
                      <ChevronRight size={13} aria-hidden="true" />
                    </span>
                  )}
                </div>
              )}
            </>
          );
          return (
            <div
              key={slide.id}
              className={`pw-hc-slide pw-hc-slide-${slide.kind}${active ? ' is-active' : ''}`}
              role="group"
              aria-roledescription="slide"
              aria-label={`第 ${slideIndex + 1} 张，共 ${total} 张`}
              aria-hidden={!active}
            >
              {link ? (
                <a
                  className="pw-hc-slide-link"
                  href={link}
                  tabIndex={active ? 0 : -1}
                  aria-label={slide.kind === 'birthday' ? `查看 ${slide.name ?? slide.title} 的熊猫档案` : slide.title}
                  {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
                >
                  {body}
                </a>
              ) : (
                body
              )}
            </div>
          );
        })}

        {total > 1 && (
          <>
            <button
              type="button"
              className="pw-hc-arrow pw-hc-arrow-prev"
              aria-label="上一张"
              onClick={() => go(index - 1)}
            >
              <ChevronLeft size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="pw-hc-arrow pw-hc-arrow-next"
              aria-label="下一张"
              onClick={() => go(index + 1)}
            >
              <ChevronRight size={18} aria-hidden="true" />
            </button>
            <div className="pw-hc-dots" role="tablist" aria-label="轮播图切换">
              {slides.map((slide, slideIndex) => (
                <button
                  key={slide.id}
                  type="button"
                  role="tab"
                  aria-selected={slideIndex === index}
                  aria-label={`查看第 ${slideIndex + 1} 张：${slide.name ?? slide.title}`}
                  className={`pw-hc-dot${slideIndex === index ? ' is-active' : ''}`}
                  onClick={() => go(slideIndex)}
                >
                  <span aria-hidden="true" />
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      <p className="pw-hc-status" aria-live="polite">
        {total > 1 ? `${index + 1} / ${total} · ${paused || reducedMotion ? '已暂停自动播放' : '自动轮播中'}` : '雪地招牌封面'}
      </p>
    </div>
  );
};
