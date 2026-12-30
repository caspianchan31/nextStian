'use client';

import './global.css';

/** Replaces the root layout when it fails, so it brings its own document and styles. */
export default function GlobalError({ retry }: { error: Error; retry: () => void }) {
  return (
    <html lang="zh-CN">
      <body className="flex min-h-screen items-center justify-center p-4">
        <title>页面加载失败</title>
        <main className="flex w-full max-w-md flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-5 text-[var(--lg-text)]">
          <div role="alert" className="flex flex-col gap-1">
            <h1 className="text-[16px] font-semibold">页面加载失败，请重试</h1>
            <p className="text-[13px] leading-relaxed text-[var(--lg-text-2)]">
              多次重试仍然失败时，请联系管理员查看服务日志。
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="lg-btn lg-btn-primary" onClick={retry}>
              重试
            </button>
            <a className="lg-btn" href="/">
              回到首页
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
