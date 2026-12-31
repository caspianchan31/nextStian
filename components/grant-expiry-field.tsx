'use client';

import { dateInputValue, isExpired, todayInputValue } from '@/lib/client/governance';

/** `value` stays undefined until edited, so an untouched expiry is not rewritten on save. */
export function GrantExpiryField({
  label,
  expiresAt,
  value,
  onChange,
}: {
  label: string;
  expiresAt: string | null | undefined;
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const shown = value ?? dateInputValue(expiresAt);

  return (
    <div className="col-span-full flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--lg-text-3)]">
      <label className="flex items-center gap-2">
        到期日（可选）
        <input
          type="date"
          aria-label={label}
          className="lg-input !w-auto !py-1 text-[12px]"
          min={todayInputValue()}
          value={shown}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {shown ? (
        <button type="button" className="lg-btn lg-btn-sm" onClick={() => onChange('')}>
          改为长期
        </button>
      ) : (
        <span>长期有效</span>
      )}
      {value === undefined && isExpired(expiresAt) && (
        <span className="lg-chip !text-[10px]" data-tone="red">
          已过期
        </span>
      )}
    </div>
  );
}
