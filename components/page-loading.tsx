/** Shown by `loading.tsx` while the next page renders, so a click answers at once and the old page does not linger. */
export function PageLoading() {
  const bar = 'rounded-full bg-[var(--lg-surface-subtle)] motion-safe:animate-pulse';
  return (
    <div role="status" aria-busy="true" className="lg-page-loading flex min-w-0 flex-1 flex-col gap-4 px-5 py-8 sm:px-7">
      <span className="sr-only">正在加载页面…</span>
      <div aria-hidden className={`h-3 w-28 ${bar}`} />
      <div aria-hidden className={`h-7 w-full max-w-[420px] ${bar}`} />
      <div aria-hidden className="mt-2 flex flex-col gap-2.5">
        <div className={`h-3.5 w-full max-w-[640px] ${bar}`} />
        <div className={`h-3.5 w-full max-w-[560px] ${bar}`} />
        <div className={`h-3.5 w-2/3 max-w-[480px] ${bar}`} />
      </div>
    </div>
  );
}
