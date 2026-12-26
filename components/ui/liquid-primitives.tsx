'use client';

import { useState, type ReactNode } from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useDismiss,
  useFocus,
  useHover,
  useInteractions,
  useRole,
  useFloating,
} from '@floating-ui/react';
import { AnimatePresence, motion } from 'motion/react';
import { Loader2 } from 'lucide-react';

export const APPLE_SPRING = { type: 'spring' as const, stiffness: 440, damping: 32 };

/** Crisp monochrome floating tooltip powered by @floating-ui/react. */
export function GlassTooltip({
  label,
  children,
}: {
  label: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'top',
    whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip(), shift({ padding: 8 })],
  });

  const hover = useHover(context, { move: false, delay: { open: 120, close: 60 } });
  const focus = useFocus(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'tooltip' });
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss, role]);

  return (
    <>
      <span ref={refs.setReference} className="inline-flex" {...getReferenceProps()}>
        {children}
      </span>
      <FloatingPortal>
        <AnimatePresence>
          {open && (
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className="pointer-events-none z-[70]"
              {...getFloatingProps()}
            >
              <motion.div
                initial={{ opacity: 0, y: 4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 3, scale: 0.97 }}
                transition={APPLE_SPRING}
                className="rounded-lg bg-[#18181B] px-2.5 py-1.5 text-[11.5px] font-medium text-white shadow-[0_10px_24px_-6px_rgba(0,0,0,0.35)] dark:bg-[#F4F4F5] dark:text-[#090A0D]"
              >
                {label}
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </FloatingPortal>
    </>
  );
}

/** Authentic Apple iOS 26 green toggle switch (Design Master 05). */
export function IOSSwitch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full p-[2px] transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] disabled:cursor-not-allowed disabled:opacity-45 ${
        checked ? 'bg-[#34C759] dark:bg-[#30D158]' : 'bg-black/[0.12] dark:bg-white/[0.14]'
      }`}
    >
      <motion.span
        layout
        transition={APPLE_SPRING}
        className="block h-[18px] w-[18px] rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.25)]"
        style={{ marginLeft: checked ? 'auto' : 0 }}
      />
    </button>
  );
}

/** Tactile spring-animated segmented control (Masters 03 & 05). */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  layoutId,
  ariaLabel,
}: {
  value: T;
  onChange: (value: T) => void;
  options: { id: T; label: string; icon?: ReactNode; hideOnMobile?: boolean }[];
  layoutId: string;
  ariaLabel: string;
}) {
  return (
    <div className="lg-tabs !rounded-[10px]" role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.id)}
            className={`relative inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[7px] px-2.5 py-1 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] ${
              active ? 'font-semibold text-[var(--lg-text)]' : 'text-[var(--lg-text-2)] hover:text-[var(--lg-text)]'
            } ${opt.hideOnMobile ? 'max-lg:hidden' : ''}`}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                className="lg-tab-lens !rounded-[7px]"
                transition={APPLE_SPRING}
              />
            )}
            {opt.icon && <span className="relative z-10 inline-flex">{opt.icon}</span>}
            <span className="relative z-10">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Monochrome Apple Ink CTA button (#18181B Light / #F4F4F5 Dark) with loading morph. */
export function PrimaryActionButton({
  loading = false,
  disabled = false,
  children,
  className = '',
  type = 'button',
  onClick,
}: {
  loading?: boolean;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  type?: 'button' | 'submit';
  onClick?: () => void;
}) {
  return (
    <motion.button
      type={type}
      whileTap={disabled || loading ? undefined : { scale: 0.97 }}
      transition={APPLE_SPRING}
      disabled={disabled || loading}
      onClick={onClick}
      className={`lg-btn lg-btn-primary ${className}`}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} /> : children}
    </motion.button>
  );
}
