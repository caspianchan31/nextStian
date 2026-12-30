import Link from 'next/link';
import { FileQuestion, Home } from 'lucide-react';

export function NotFoundView() {
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-5 py-20 text-center">
      <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)]">
        <FileQuestion className="h-5 w-5" strokeWidth={1.8} />
      </span>
      <h1 className="text-[18px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">找不到这个页面</h1>
      <p className="max-w-md text-[13px] leading-relaxed text-[var(--lg-text-2)]">
        链接可能已经改动，页面可能已删除，或者当前账号没有查看权限。
      </p>
      <Link className="lg-btn lg-btn-primary mt-1" href="/docs">
        <Home className="h-3.5 w-3.5" strokeWidth={2} />
        回到文档首页
      </Link>
    </div>
  );
}
