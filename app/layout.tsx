import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import './global.css';
import './theme-sky.css';

export const metadata: Metadata = {
  title: { default: 'NextStian Docs', template: '%s · NextStian Docs' },
  description: '基于 Fumadocs 的 AI 文档平台 — 人类与 Agent 实时协同读写',
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col selection:bg-[var(--lg-accent-soft)] selection:text-[var(--lg-accent)]">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
