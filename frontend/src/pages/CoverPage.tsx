import React from 'react';
import { ArrowRight, History } from 'lucide-react';
import pandaCoverSnow from '../assets/panda-cover-c-snow.svg';
import bambooLandscape from '../assets/bamboo-landscape.svg';
import { BrandMark } from '../components/BrandMark';
import { NavigateOptions, WorkbenchRoute } from '../types/verification';

interface CoverPageProps {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}

const WORKFLOW_STEPS = [
  {
    num: '01',
    title: 'AI 主动采集',
    desc: '从机构确认的可信网站与关键词搜索中发现网页，AI 抽取逐字事实，并与本地示例档案库自动比对。',
  },
  {
    num: '02',
    title: '冲突人工裁决',
    desc: '无冲突事实自动进入待发布队列；身份歧义或字段冲突会并列展示多方原文与来源，交由志愿者裁决。',
  },
  {
    num: '03',
    title: '版本留痕，导出',
    desc: '每次写入都生成不可变版本与证据引用，审核结果可随时回溯，并导出多工作表 Excel 审核台账。',
  },
];

const PRINCIPLES = [
  { index: 'I', text: '仅在机构确认的可信来源与授权范围内检索' },
  { index: 'II', text: '每一条候选修订均保留原文摘录、来源链接与日期口径' },
  { index: 'III', text: '冲突事实并列呈现，证据不足明确标记待核实' },
  { index: 'IV', text: '支持单条重新核验并完整保留历次审核与裁决记录' },
];

export const CoverPage: React.FC<CoverPageProps> = ({ onNavigate }) => {
  return (
    <div className="min-h-screen bg-[var(--surface-page)] text-[var(--ink-primary)]">
      {/* Pure-White WWF-Style Sticky Header */}
      <header className="sticky top-0 z-30 w-full h-16 bg-[var(--surface-page)] border-b border-[var(--border-hairline)]">
        <div className="max-w-[1440px] h-full mx-auto px-8 lg:px-14 flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 min-w-0">
            <BrandMark className="w-7 h-7 shrink-0" tone="dark" />
            <div className="flex items-baseline gap-2.5 min-w-0">
              <span className="font-editorial text-[20px] font-semibold tracking-tight text-[var(--ink-primary)] whitespace-nowrap">
                熊猫万象
              </span>
              <span className="font-mono-num text-[10.5px] tracking-[0.14em] text-[var(--ink-secondary)] uppercase hidden lg:inline whitespace-nowrap">
                PANDA ATLAS
              </span>
            </div>
            <span className="h-3.5 w-px bg-[var(--border-hairline)] hidden sm:inline-block" aria-hidden="true" />
            <span className="text-[13px] font-medium text-[var(--ink-secondary)] hidden sm:inline whitespace-nowrap">
              AI 工作台
            </span>
          </div>

          <nav aria-label="封面导航" className="flex items-center gap-7 lg:gap-8">
            <a
              href="#workflow"
              className="text-[13.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] transition-colors hidden md:inline whitespace-nowrap"
            >
              工作方式
            </a>
            <a
              href="#principles"
              className="text-[13.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] transition-colors hidden md:inline whitespace-nowrap"
            >
              核验原则
            </a>
            <button
              type="button"
              onClick={() => onNavigate('review')}
              className="text-[13.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] transition-colors hidden md:inline whitespace-nowrap"
            >
              证据审核
            </button>
            <button
              type="button"
              onClick={() => onNavigate('overview')}
              className="px-4 py-2 rounded-[5px] bg-[var(--status-update)] text-white text-[13.5px] font-medium hover:opacity-92 transition-opacity whitespace-nowrap"
            >
              进入工作台
            </button>
          </nav>
        </div>
      </header>

      {/* Option C Hero: Snowy Sichuan Habitat Photography + Clean White/Zinc Editorial Left */}
      <section className="relative w-full h-[calc(100vh-64px)] min-h-[580px] max-h-[960px] bg-[var(--surface-subtle)] overflow-hidden flex flex-col justify-center">
        <img
          src={pandaCoverSnow}
          alt="AI 生成四川雪岭冬日竹林大熊猫栖息地纪实摄影"
          className="absolute inset-0 w-full h-full object-cover object-[72%_center] select-none"
        />

        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              'linear-gradient(90deg, rgba(255,255,255,0.90) 0%, rgba(255,255,255,0.68) 36%, rgba(255,255,255,0.14) 56%, rgba(255,255,255,0) 70%)',
          }}
        />

        <div className="relative z-10 w-full max-w-[1440px] mx-auto px-8 lg:px-14 py-12">
          <div className="max-w-[560px] 2xl:max-w-[640px]">
            <div className="flex items-center gap-2.5 mb-5">
              <span className="w-6 h-[2px] bg-[var(--status-update)]" aria-hidden="true" />
              <p className="text-[12.5px] tracking-[0.14em] text-[var(--ink-primary)] font-medium">
                PandaAtlas · 熊猫万象
              </p>
            </div>

            <h1 className="font-editorial text-[42px] sm:text-[50px] lg:text-[56px] 2xl:text-[64px] leading-[1.14] tracking-[-0.02em] font-semibold text-[var(--ink-primary)]">
              让每一次百科修订，
              <br />
              都有据可查。
            </h1>

            <p className="mt-5 text-[15.5px] lg:text-[17px] leading-[1.75] text-[var(--ink-primary)] max-w-[46ch]">
              在机构确认的可信来源中查证原文、逐字段比对更新与冲突，由志愿者作出最终审定。
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3.5">
              <button
                type="button"
                onClick={() => onNavigate('overview')}
                className="inline-flex items-center gap-2 px-6 py-3 rounded-[5px] bg-[var(--status-update)] text-white text-[14.5px] font-medium hover:opacity-92 transition-opacity whitespace-nowrap"
              >
                <span>开始核验</span>
                <ArrowRight className="w-4 h-4" strokeWidth={2} />
              </button>

              <button
                type="button"
                onClick={() => onNavigate('export')}
                className="inline-flex items-center gap-2 px-5 py-3 rounded-[5px] bg-white border border-[var(--border-hairline)] text-[var(--ink-primary)] text-[14.5px] font-medium hover:border-[var(--ink-primary)] transition-colors whitespace-nowrap"
              >
                <History className="w-4 h-4 text-[var(--ink-secondary)]" strokeWidth={1.8} />
                <span>查看历史任务</span>
              </button>
            </div>
          </div>
        </div>

        <p className="absolute bottom-4 right-8 lg:right-14 z-10 text-[11.5px] tracking-[0.02em] text-[var(--ink-primary)] bg-white/90 border border-[var(--border-hairline)] px-2.5 py-1 rounded-[4px]">
          图：AI 生成自然摄影风格设计素材 · 非真实大熊猫个体
        </p>
      </section>

      {/* Editorial Method Section */}
      <section id="workflow" className="bg-[var(--surface-page)] py-20 lg:py-28 border-b border-[var(--border-hairline)]">
        <div className="max-w-[1440px] mx-auto px-8 lg:px-14 grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-16 items-start">
          <div className="lg:col-span-5">
            <div className="flex items-center gap-2.5 mb-4">
              <span className="w-5 h-[2px] bg-[var(--status-update)]" aria-hidden="true" />
              <p className="text-[12px] tracking-[0.16em] text-[var(--ink-secondary)] font-medium uppercase">
                工作方式 · WORKFLOW
              </p>
            </div>
            <h2 className="font-editorial text-[30px] lg:text-[36px] leading-[1.28] tracking-[-0.015em] font-medium text-[var(--ink-primary)] max-w-[15em]">
              百科的每一个字段，都应能追溯到一句原文。
            </h2>
            <p className="mt-5 text-[15px] leading-[1.75] text-[var(--ink-secondary)] max-w-[38ch]">
              本期原型基于我方 904 只大熊猫档案库，演示 AI 主动查证、人工冲突裁决与不可变版本追溯的完整闭环。
            </p>
          </div>

          <div className="lg:col-span-7 border-t border-[var(--border-hairline)]">
            {WORKFLOW_STEPS.map((step) => (
              <div
                key={step.num}
                className="py-8 border-b border-[var(--border-hairline)] grid grid-cols-1 sm:grid-cols-12 gap-3 sm:gap-8 items-baseline"
              >
                <div className="sm:col-span-2">
                  <span className="font-mono-num text-[22px] lg:text-[26px] font-medium text-[var(--ink-secondary)]">
                    {step.num}
                  </span>
                </div>
                <div className="sm:col-span-10">
                  <h3 className="text-[16.5px] font-semibold text-[var(--ink-primary)] mb-2">{step.title}</h3>
                  <p className="text-[15px] leading-[1.7] text-[var(--ink-secondary)]">{step.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Conservation Landscape & Principles */}
      <section id="principles" className="bg-[var(--surface-subtle)] py-20 lg:py-28 border-b border-[var(--border-hairline)]">
        <div className="max-w-[1440px] mx-auto px-8 lg:px-14 grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-16 items-center">
          <div className="lg:col-span-7">
            <div className="overflow-hidden border border-[var(--border-hairline)] bg-white">
              <img
                src={bambooLandscape}
                alt="AI 生成清晨薄雾中的四川竹海山峦风景设计素材"
                className="w-full aspect-[16/10] object-cover"
              />
            </div>
            <p className="mt-3 text-[12.5px] text-[var(--ink-secondary)]">
              图：AI 生成四川竹海风景设计素材 · 仅作自然保护视觉呈现
            </p>
          </div>

          <div className="lg:col-span-5">
            <blockquote className="font-editorial text-[26px] lg:text-[32px] leading-[1.35] tracking-[-0.015em] font-medium text-[var(--ink-primary)] mb-8">
              AI 负责查证与比对，
              <br />
              人负责最终判断。
            </blockquote>

            <div className="border-t border-[var(--border-hairline)]">
              {PRINCIPLES.map((item) => (
                <div
                  key={item.index}
                  className="py-4 border-b border-[var(--border-hairline)] flex items-baseline gap-4"
                >
                  <span className="font-mono-num text-[12px] font-medium text-[var(--ink-secondary)] w-5 shrink-0">
                    {item.index}
                  </span>
                  <p className="text-[15px] leading-[1.65] text-[var(--ink-primary)]">{item.text}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Pure-White Editorial Footer */}
      <footer className="bg-[var(--surface-page)] text-[var(--ink-primary)] py-12">
        <div className="max-w-[1440px] mx-auto px-8 lg:px-14 flex flex-col md:flex-row items-start md:items-end justify-between gap-6">
          <div>
            <div className="flex items-center gap-2.5 mb-2">
              <BrandMark className="w-5 h-5" tone="dark" />
              <span className="font-editorial text-[17.5px] font-semibold text-[var(--ink-primary)]">
                熊猫万象 · AI 工作台
              </span>
            </div>
            <p className="text-[13.5px] text-[var(--ink-secondary)]">
              PANDA ATLAS · 让生命被了解，让守护被看见
            </p>
            <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
              学习演示 · 辅助志愿者人工审核百科修订
            </p>
          </div>

          <div className="md:text-right space-y-2">
            <p className="text-[12.5px] text-[var(--ink-secondary)] max-w-md leading-relaxed">
              AI 向善比赛第 4 题原型页面。当前基于 904 只大熊猫档案库，演示 AI 主动查证、人工冲突裁决与版本追溯的完整闭环；配图为 AI 生成设计素材。
            </p>
            <button
              type="button"
              onClick={() => onNavigate('review')}
              className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--status-update)] hover:underline underline-offset-4"
            >
              <span>进入证据审核中心</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
};
