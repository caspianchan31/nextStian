'use client';

import Link from 'next/link';
import { AlertTriangle, BookOpen, RotateCcw } from 'lucide-react';
import { ViewPage } from '@/components/view-page';

/** The only error boundary of the app area, so it cannot assume which page failed or why. */
export default function ErrorPage({ retry }: { error: Error; retry: () => void }) {
  return (
    <ViewPage eyebrow="出错了" title="页面加载失败">
      <div className="px-5 pb-8 sm:px-7">
        <div className="flex max-w-xl flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <div role="alert" className="flex items-start gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[var(--lg-red-soft)] text-[var(--lg-red)]">
              <AlertTriangle className="h-4 w-4" strokeWidth={2} />
            </span>
            <div className="flex flex-col gap-1">
              <div className="text-[14px] font-semibold text-[var(--lg-text)]">页面加载失败，请重试</div>
              <p className="text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                你的内容没有因此改变。多次重试仍然失败时，请联系管理员查看服务日志。
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="lg-btn lg-btn-primary" onClick={retry}>
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
              重试
            </button>
            <Link className="lg-btn" href="/docs">
              <BookOpen className="h-3.5 w-3.5" strokeWidth={2} />
              回到文档首页
            </Link>
          </div>
        </div>
      </div>
    </ViewPage>
  );
}
