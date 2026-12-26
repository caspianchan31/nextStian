'use client';

import Link from 'next/link';
import { AlertTriangle, FilePenLine, RotateCcw } from 'lucide-react';
import { ViewPage } from '@/components/view-page';

/** Reached when a file edited outside the app cannot be rendered. */
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <ViewPage eyebrow="渲染失败" title="这个页面无法显示">
      <div className="px-5 pb-8 sm:px-7">
        <div className="flex max-w-xl flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <div className="flex items-start gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[var(--lg-red-soft)] text-[var(--lg-red)]">
              <AlertTriangle className="h-4 w-4" strokeWidth={2} />
            </span>
            <div className="flex flex-col gap-1">
              <div className="text-[14px] font-semibold text-[var(--lg-text)]">MDX 组件解析异常</div>
              <p className="text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                可能是文件里的组件写法不完整或属性格式不符合白名单要求。请在编辑页修复或回滚到上一个稳定快照。
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="lg-btn" onClick={reset}>
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
              重试渲染
            </button>
            <Link className="lg-btn lg-btn-primary" href="/edit">
              <FilePenLine className="h-3.5 w-3.5" strokeWidth={2} />
              打开编辑页
            </Link>
          </div>
        </div>
      </div>
    </ViewPage>
  );
}
