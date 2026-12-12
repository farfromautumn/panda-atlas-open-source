import React from 'react';
import { HomeBannerSettingsPanel } from '../components/HomeBannerSettingsPanel';
import { SearchAndSitesSettingsPanel } from '../components/SearchAndSitesSettingsPanel';
import { WorkspaceAuthControls } from '../components/WorkspaceAuthControls';
import { AISettingsPanel } from './AISettingsPage';
import { ExperienceSettingsPanel } from './ExperiencePage';
import { AdminPageHeader, AdminShell } from '../components/admin/AdminShell';
import { NavigateOptions, SettingsTabKey, WorkbenchRoute } from '../types/verification';

interface SettingsPageProps {
  activeTab: SettingsTabKey;
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const SETTINGS_TABS: Array<{ key: SettingsTabKey; label: string }> = [
  { key: 'ai', label: 'AI 模型与密钥' },
  { key: 'banners', label: '百科首页轮播' },
  { key: 'sources', label: '搜索引擎与关注网站' },
  { key: 'experiences', label: '审核经验与规则' },
  { key: 'account', label: '账号与权限' },
];

export const SettingsPage: React.FC<SettingsPageProps> = ({ activeTab, onNavigate }) => (
  <AdminShell active="settings" onNavigate={onNavigate}>
    <AdminPageHeader
      eyebrow="04 · 系统设置"
      title="高级系统设置"
      description="集中管理 AI 模型密钥与月度预算、百科首页轮播、搜索引擎与关注网站白名单、审核经验规则以及账号权限信息。"
    />

    <div className="w-full min-w-0 max-w-full rounded-xl border border-slate-200 bg-white shadow-sm">
      <div
        role="tablist"
        aria-label="系统设置分类"
        className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-200 px-3 sm:gap-x-6 sm:px-4"
      >
        {SETTINGS_TABS.map((tab) => {
          const selected = tab.key === activeTab;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onNavigate('settings', { tab: tab.key })}
              className={`-mb-px border-b-2 pb-2.5 pt-3 text-[13.5px] whitespace-nowrap transition-colors ${
                selected
                  ? 'border-[#1E3A5F] text-[#1E3A5F] font-semibold'
                  : 'border-transparent text-slate-500 hover:text-[#0F172A]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div className="p-4 sm:p-5">
        {activeTab === 'ai' && <AISettingsPanel onNavigate={onNavigate} />}
        {activeTab === 'banners' && <HomeBannerSettingsPanel />}
        {activeTab === 'sources' && <SearchAndSitesSettingsPanel onNavigate={onNavigate} />}
        {activeTab === 'experiences' && <ExperienceSettingsPanel />}
        {activeTab === 'account' && <WorkspaceAuthControls />}
      </div>
    </div>
  </AdminShell>
);
