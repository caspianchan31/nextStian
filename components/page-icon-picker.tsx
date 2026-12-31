'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { EmojiPicker } from 'frimousse';
import { SmilePlus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/client/api';
import { PAGE_LINE_ICONS, PageIcon } from './page-icon';

type Tab = 'emoji' | 'line';

const TAB_LABELS: Record<Tab, string> = { emoji: '表情', line: '线条图标' };

/** Read by Frimousse as `<url>/<locale>/data.json`; served by `app/emojibase`. */
const EMOJI_DATA_URL = '/emojibase';

function EmojiTab({ onPick }: { onPick: (emoji: string) => void }) {
  return (
    <EmojiPicker.Root
      locale="zh"
      emojibaseUrl={EMOJI_DATA_URL}
      columns={8}
      onEmojiSelect={({ emoji }) => onPick(emoji)}
      className="lg-emoji-picker flex h-[300px] w-full flex-col gap-2"
    >
      <EmojiPicker.Search aria-label="搜索表情" placeholder="搜索表情" className="lg-input !py-1.5 !text-[12.5px]" />
      <EmojiPicker.Viewport aria-label="表情列表" className="lg-emoji-viewport relative flex-1">
        <EmojiPicker.Loading className="absolute inset-0 grid place-items-center text-[12px] text-[var(--lg-text-3)]">
          正在加载表情…
        </EmojiPicker.Loading>
        <EmojiPicker.Empty className="absolute inset-0 grid place-items-center text-[12px] text-[var(--lg-text-3)]">
          没有找到表情
        </EmojiPicker.Empty>
        <EmojiPicker.List
          className="select-none pb-1"
          components={{
            CategoryHeader: ({ category, ...props }) => (
              <div
                {...props}
                className="bg-[var(--lg-sheet)] px-1 pb-1 pt-2 text-[11px] font-medium text-[var(--lg-text-3)]"
              >
                {category.label}
              </div>
            ),
            Row: ({ children, ...props }) => (
              <div {...props} className="gap-0.5">
                {children}
              </div>
            ),
            Emoji: ({ emoji, ...props }) => (
              <button {...props} className="lg-emoji-cell">
                {emoji.emoji}
              </button>
            ),
          }}
        />
      </EmojiPicker.Viewport>
    </EmojiPicker.Root>
  );
}

function LineTab({ current, onPick }: { current?: string; onPick: (name: string) => void }) {
  return (
    <div role="group" aria-label="线条图标" className="grid h-[300px] grid-cols-8 content-start gap-0.5 overflow-y-auto">
      {Object.keys(PAGE_LINE_ICONS).map((name) => (
        <button
          key={name}
          type="button"
          aria-label={name}
          aria-pressed={current === name}
          title={name}
          onClick={() => onPick(name)}
          className="lg-emoji-cell"
        >
          <PageIcon icon={name} className="!h-5 !w-5 !text-[17px] !text-[var(--lg-text-2)]" />
        </button>
      ))}
    </div>
  );
}

/**
 * The icon above a page title. People who can edit the page click it to pick an emoji or a line
 * icon, saved as the frontmatter `icon` field; everyone else only sees the icon.
 */
export function PageIconPicker({
  space,
  path,
  version,
  icon,
  editable,
}: {
  space: string;
  path: string;
  version: number;
  icon?: string;
  editable: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('emoji');
  const [busy, setBusy] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useClick(context),
    useDismiss(context),
    useRole(context, { role: 'dialog' }),
  ]);

  if (!editable) {
    return icon ? (
      <div data-page-title-icon className="mb-2">
        <PageIcon icon={icon} className="lg-title-icon" />
      </div>
    ) : null;
  }

  async function save(next: string | null) {
    if (busy) return;
    setBusy(true);
    try {
      await api('/api/admin/doc', 'PATCH', { space, path, icon: next, expectedVersion: version });
      toast.success(next ? '页面图标已更新' : '页面图标已移除');
      setOpen(false);
      router.refresh();
    } catch (error) {
      toast.error((error as Error).message || '页面图标没有保存');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-page-title-icon className="mb-2">
      <button
        ref={refs.setReference}
        type="button"
        aria-label={icon ? '更换页面图标' : '添加页面图标'}
        title={icon ? '更换页面图标' : '添加页面图标'}
        className={icon ? 'lg-title-icon-btn' : 'lg-title-icon-add'}
        {...getReferenceProps()}
      >
        {icon ? (
          <PageIcon icon={icon} className="lg-title-icon" />
        ) : (
          <>
            <SmilePlus className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
            <span>添加图标</span>
          </>
        )}
      </button>
      {open && (
        <FloatingPortal>
          <FloatingFocusManager context={context} modal={false}>
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              aria-label="选择页面图标"
              aria-busy={busy || undefined}
              className="lg-float z-[65] flex w-[316px] flex-col gap-2 p-2.5"
              {...getFloatingProps()}
            >
              <div className="flex items-center gap-1">
                <div role="tablist" aria-label="图标类型" className="flex items-center gap-1">
                  {(Object.keys(TAB_LABELS) as Tab[]).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={tab === value}
                      onClick={() => setTab(value)}
                      className="lg-tab !px-2.5 !py-1 !text-[12px]"
                    >
                      {TAB_LABELS[value]}
                    </button>
                  ))}
                </div>
                {icon && (
                  <button
                    type="button"
                    onClick={() => save(null)}
                    disabled={busy}
                    className="lg-btn lg-btn-sm ms-auto !text-[12px]"
                  >
                    移除
                  </button>
                )}
              </div>
              <div role="tabpanel" aria-label={TAB_LABELS[tab]}>
                {tab === 'emoji' ? <EmojiTab onPick={save} /> : <LineTab current={icon} onPick={save} />}
              </div>
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </div>
  );
}
