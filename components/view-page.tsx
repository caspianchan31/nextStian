import type { ReactNode } from 'react';

/** Wide architectural view header inside the unified workspace sheet (Masters 04 & 05). */
export function ViewPage({
  eyebrow,
  title,
  description,
  compact = false,
  children,
}: {
  eyebrow?: string;
  title?: string;
  description?: string;
  compact?: boolean;
  children: ReactNode;
}) {
  if (compact) {
    return <div className="flex min-w-0 flex-1 flex-col">{children}</div>;
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {(eyebrow || title || description) && (
        <div className="px-5 pt-6 pb-4 sm:px-7">
          {eyebrow && (
            <div className="lg-mono text-[11.5px] font-medium text-[var(--lg-text-3)]">{eyebrow}</div>
          )}
          {title && (
            <h1 className="mt-1 text-[1.6rem] font-bold leading-[1.2] tracking-[-0.028em] text-[var(--lg-text)]">
              {title}
            </h1>
          )}
          {description && (
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--lg-text-2)]">{description}</p>
          )}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
