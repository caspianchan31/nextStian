'use client';

import Link from 'next/link';
import { BookOpen, KeyRound, LayoutGrid, Sparkles } from 'lucide-react';
import { useTheme } from 'fumadocs-ui/provider/base';
import { SKY_THEME } from '@/lib/client/theme';

const quickLinks = [
  {
    href: '/docs',
    label: '文档阅读',
    description: '返回知识库首页',
    icon: BookOpen,
  },
  {
    href: '/keys',
    label: 'API Key',
    description: '管理 Agent 接入与权限',
    icon: KeyRound,
  },
  {
    href: '/spaces',
    label: '空间设置',
    description: '管理成员、权限和审计',
    icon: LayoutGrid,
  },
  {
    href: '/proposals',
    label: '提案审批',
    description: '查看待审核的内容变更',
    icon: Sparkles,
  },
] as const;

export function UserCenterTools() {
  const { resolvedTheme, setTheme } = useTheme();

  return (
    <section className="px-5 pb-6 sm:px-7" aria-labelledby="user-center-tools-title">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 id="user-center-tools-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
            常用入口
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">从这里快速回到常用的工作区域。</p>
        </div>
        <div className="lg-theme-pill" role="group" aria-label="切换外观主题">
          <button
            type="button"
            className="lg-theme-opt !w-auto !px-2.5 text-[11px]"
            data-active={resolvedTheme === 'light'}
            aria-pressed={resolvedTheme === 'light'}
            onClick={() => setTheme('light')}
          >
            浅色
          </button>
          <button
            type="button"
            className="lg-theme-opt !w-auto !px-2.5 text-[11px]"
            data-active={resolvedTheme === 'dark'}
            aria-pressed={resolvedTheme === 'dark'}
            onClick={() => setTheme('dark')}
          >
            深色
          </button>
          <button
            type="button"
            className="lg-theme-opt !w-auto !px-2.5 text-[11px]"
            data-active={resolvedTheme === SKY_THEME}
            aria-pressed={resolvedTheme === SKY_THEME}
            onClick={() => setTheme(SKY_THEME)}
          >
            晴空
          </button>
        </div>
      </div>

      <div className="mt-4 grid gap-2.5 sm:grid-cols-2">
        {quickLinks.map(({ href, label, description, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            className="lg-float flex items-center gap-3 p-3.5 transition-colors hover:border-[var(--lg-border-strong)] hover:bg-[var(--lg-accent-soft)]"
          >
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-[var(--lg-ink)] text-[var(--lg-ink-fg)]">
              <Icon className="h-4 w-4" strokeWidth={1.8} />
            </span>
            <span className="min-w-0">
              <span className="block text-[13px] font-semibold text-[var(--lg-text)]">{label}</span>
              <span className="mt-0.5 block truncate text-[11.5px] text-[var(--lg-text-3)]">{description}</span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
