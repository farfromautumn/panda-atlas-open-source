import React, { lazy, Suspense, useEffect } from 'react';
import { Sprout } from 'lucide-react';
import './publicWiki.css';
import type { PublicPageName, PublicPageRoute } from './publicApi';
import { PublicHomePage } from './PublicHomePage';

const PublicPandaDetailPage = lazy(() =>
  import('./PublicPandaDetailPage').then((module) => ({ default: module.PublicPandaDetailPage })),
);
const PublicFamilyTreePage = lazy(() =>
  import('./PublicPandaDetailPage').then((module) => ({ default: module.PublicFamilyTreePage })),
);
const PublicGoodPage = lazy(() =>
  import('./PublicGoodPage').then((module) => ({ default: module.PublicGoodPage })),
);
const PublicHomesPage = lazy(() =>
  import('./PublicHomesPage').then((module) => ({ default: module.PublicHomesPage })),
);
const PublicGuardiansPage = lazy(() =>
  import('./PublicGuardiansPage').then((module) => ({ default: module.PublicGuardiansPage })),
);

export type { PublicPageName, PublicPageRoute } from './publicApi';

const NAV_ITEMS: Array<{ key: string; name: PublicPageName; label: string; href: string }> = [
  { key: 'home', name: 'home', label: '首页', href: '#/' },
  { key: 'all-pandas', name: 'home', label: '全部大熊猫', href: '#/?view=all' },
  { key: 'family-tree', name: 'family-tree', label: '家族谱系', href: '#/family-tree' },
  { key: 'homes', name: 'homes', label: '熊猫家园', href: '#/homes' },
  { key: 'guardians', name: 'guardians', label: '熊猫守护者', href: '#/guardians' },
  { key: 'public-good', name: 'public-good', label: '公益计划', href: '#/public-good' },
];

const isNavActive = (key: string, active: PublicPageName): boolean => {
  if (key === 'home') return active === 'home' || active === 'panda';
  if (key === 'all-pandas') return false;
  return active === key;
};

export function readPublicPageRoute(pathPart: string): PublicPageRoute | null {
  const [rawPath, rawFragment] = pathPart.split('#');
  const fragment = (rawFragment ?? '').trim();
  const path = rawPath.replace(/\/+$/, '') || '/';
  const withSection = (route: PublicPageRoute): PublicPageRoute =>
    fragment ? { ...route, section: fragment } : route;
  if (path === '/' || path === '/public') return { name: 'home' };
  if (path === '/homes') return { name: 'homes' };
  // 旧链接 `#/institutions` 平滑并入「熊猫家园」并默认停在「园所基地」分类。
  if (path === '/institutions') return { name: 'homes', initialTab: 'institution' };
  if (path === '/guardians') return { name: 'guardians' };
  if (path === '/family-tree') return { name: 'family-tree' };
  if (path === '/public-good') return { name: 'public-good' };
  const pandaMatch = /^\/panda\/([^/]+)$/.exec(path);
  if (pandaMatch) {
    try {
      return withSection({ name: 'panda', pandaId: decodeURIComponent(pandaMatch[1]) });
    } catch {
      return withSection({ name: 'panda', pandaId: pandaMatch[1] });
    }
  }
  return null;
}

const PublicHeader: React.FC<{ active: PublicPageName }> = ({ active }) => (
  <header className="pw-header">
    <div className="pw-header-inner">
      <a className="pw-brand" href="#/" aria-label="熊猫万象首页">
        <span className="pw-brand-mark"><Sprout size={18} strokeWidth={1.8} /></span>
        <span className="pw-brand-text">
          <strong>熊猫万象</strong>
          <small>PANDA ATLAS</small>
        </span>
      </a>
      <nav className="pw-nav" aria-label="公众页导航">
        {NAV_ITEMS.map((item) => {
          const isActive = isNavActive(item.key, active);
          return (
            <a
              key={item.key}
              href={item.href}
              className={isActive ? 'pw-nav-link pw-nav-active' : 'pw-nav-link'}
            >
              {item.label}
            </a>
          );
        })}
      </nav>
      <a className="pw-admin-link" href="#/admin">AI 工作台</a>
    </div>
  </header>
);

const PublicFooter: React.FC = () => (
  <footer className="pw-footer">
    <div className="pw-footer-inner">
      <div>
        <span className="pw-brand-mark pw-brand-mark-small"><Sprout size={15} strokeWidth={1.8} /></span>
        <strong>熊猫万象</strong>
        <small className="pw-footer-brand-en">PANDA ATLAS</small>
        <p>让生命被了解，让守护被看见 · 已审核机构档案驱动，亲缘与时间线均标注原文依据。</p>
      </div>
      <div className="pw-footer-links">
        <a href="#/">首页</a>
        <a href="#/?view=all">全部大熊猫</a>
        <a href="#/family-tree">家族谱系</a>
        <a href="#/homes">熊猫家园</a>
        <a href="#/guardians">熊猫守护者</a>
        <a href="#/public-good">公益计划</a>
        <a href="#/admin">AI 工作台</a>
      </div>
    </div>
  </footer>
);

const PAGE_TITLES: Record<PublicPageName, string> = {
  home: '首页',
  panda: '个体档案',
  'family-tree': '家族谱系',
  homes: '熊猫家园',
  guardians: '熊猫守护者',
  'public-good': '公益计划',
};

export const PublicWikiApp: React.FC<{ page: PublicPageRoute }> = ({ page }) => {
  useEffect(() => {
    window.scrollTo({ top: 0 });
    document.title = `${PAGE_TITLES[page.name]} · 熊猫万象 · PANDA ATLAS`;
  }, [page.name, page.pandaId]);

  return (
    <div className="pw-app">
      <PublicHeader active={page.name} />
      <main className="pw-main">
        <Suspense fallback={<div className="pw-state pw-state-page" role="status">正在打开页面…</div>}>
          {page.name === 'home' && <PublicHomePage />}
          {page.name === 'panda' && (
            page.pandaId ? (
              <PublicPandaDetailPage
                key={page.pandaId}
                pandaId={page.pandaId}
                initialSection={page.section}
              />
            ) : (
              <PublicHomePage />
            )
          )}
          {page.name === 'family-tree' && <PublicFamilyTreePage />}
          {page.name === 'homes' && <PublicHomesPage initialTab={page.initialTab} />}
          {page.name === 'guardians' && <PublicGuardiansPage />}
          {page.name === 'public-good' && <PublicGoodPage />}
        </Suspense>
      </main>
      <PublicFooter />
    </div>
  );
};
