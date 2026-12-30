'use client';

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  FloatingFocusManager,
  FloatingOverlay,
  FloatingPortal,
  useDismiss,
  useFloating,
  useInteractions,
  useMergeRefs,
  useRole,
} from '@floating-ui/react';

/**
 * Modal form dialog: Esc closes, Enter submits and focus stays inside. Focus starts on the
 * `[data-autofocus]` element, or the submit button, moves again whenever `view` changes, and
 * comes back there when a busy (disabled) control dropped it.
 */
function focusDefault(form: HTMLFormElement) {
  const target =
    form.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ??
    form.querySelector<HTMLElement>('[type="submit"]:not(:disabled)');
  (target ?? form).focus();
}

export function ModalDialog({
  role = 'dialog',
  labelledBy,
  describedBy,
  className = '',
  view = '',
  busy = false,
  onClose,
  onSubmit,
  children,
}: {
  role?: 'dialog' | 'alertdialog';
  labelledBy: string;
  describedBy?: string;
  className?: string;
  view?: string;
  busy?: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [initiallyFocused] = useState(() =>
    typeof document === 'undefined' || document.activeElement === document.body
      ? null
      : (document.activeElement as HTMLElement | null),
  );
  opener.current = initiallyFocused;
  const { refs, context } = useFloating({
    open: true,
    onOpenChange: (open) => {
      if (!open && !busy) onClose();
    },
  });
  const dismiss = useDismiss(context, { outsidePress: false });
  const roleProps = useRole(context, { role });
  const { getFloatingProps } = useInteractions([dismiss, roleProps]);
  const ref = useMergeRefs<HTMLFormElement>([refs.setFloating, setForm]);

  useLayoutEffect(() => {
    if (form) focusDefault(form);
  }, [form, view]);

  useLayoutEffect(() => {
    if (form && !busy && !form.contains(document.activeElement)) focusDefault(form);
  }, [form, busy]);

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    // A held Enter from the menu item that opened the dialog must not confirm it.
    if (event.repeat) {
      event.preventDefault();
    } else if (event.target instanceof HTMLSelectElement) {
      event.preventDefault();
      event.currentTarget.querySelector<HTMLButtonElement>('[type="submit"]')?.click();
    }
  }

  return (
    <FloatingPortal>
      <FloatingOverlay
        lockScroll
        className="z-[90] flex items-center justify-center bg-black/25 p-4 backdrop-blur-[6px] dark:bg-black/60"
        onMouseDown={(event) => {
          // A press on the backdrop must not pull focus out of the dialog.
          if (event.target === event.currentTarget) event.preventDefault();
        }}
      >
        <FloatingFocusManager context={context} initialFocus={-1} returnFocus={opener} restoreFocus>
          <form
            ref={ref}
            noValidate
            tabIndex={-1}
            aria-modal="true"
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
            className={`lg-float max-h-[calc(100dvh-2rem)] w-full overflow-y-auto p-5 outline-none sm:p-6 ${className}`}
            {...getFloatingProps({
              onKeyDown: handleKeyDown,
              onSubmit: (event) => {
                event.preventDefault();
                if (!busy) onSubmit();
              },
            })}
          >
            {children}
          </form>
        </FloatingFocusManager>
      </FloatingOverlay>
    </FloatingPortal>
  );
}
