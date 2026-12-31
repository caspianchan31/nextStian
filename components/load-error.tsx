'use client';

import { AlertTriangle, RotateCcw } from 'lucide-react';

/** A request that failed, said as such, so it is not mistaken for an empty or still loading view. */
export function LoadError({
  title,
  message,
  onRetry,
}: {
  title: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <AlertTriangle className="h-5 w-5 text-[var(--lg-amber)]" strokeWidth={1.8} />
      <div className="text-[14px] font-semibold text-[var(--lg-text)]">{title}</div>
      <p className="max-w-md text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">{message}</p>
      <button type="button" className="lg-btn lg-btn-sm" onClick={onRetry}>
        <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
        重试
      </button>
    </div>
  );
}
