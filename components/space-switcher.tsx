'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useListNavigation,
  useRole,
} from '@floating-ui/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, ChevronDown, Globe, Lock, Plus, Settings, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import { SPACE_VISIBILITIES, type SpaceVisibility } from '@/lib/auth/types';
import {
  buildSpaceSwitchUrl,
  createSpace,
  DEFAULT_SPACE_SLUG,
  fetchSpaces,
  setRememberedSpace,
  validateClientSpaceSlug,
  VISIBILITY_META,
  type SpaceNavItem,
  type SpaceSummary,
} from '@/lib/client/spaces';
import { IOSSwitch, PrimaryActionButton } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

const SWITCHER_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32 };

export function SpaceVisibilityIcon({
  visibility,
  className = 'h-3.5 w-3.5',
}: {
  visibility: SpaceVisibility;
  className?: string;
}) {
  if (visibility === 'public') return <Globe className={className} strokeWidth={1.8} />;
  if (visibility === 'internal') return <Users className={className} strokeWidth={1.8} />;
  return <Lock className={className} strokeWidth={1.8} />;
}

export function SpaceVisibilityBadge({
  visibility,
  className,
}: {
  visibility: SpaceVisibility;
  className?: string;
}) {
  return (
    <span
      className={`lg-vis-badge${className ? ` ${className}` : ''}`}
      data-visibility={visibility}
    >
      {VISIBILITY_META[visibility].zhLabel}
    </span>
  );
}

interface CreateSpaceModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (space: SpaceSummary) => void;
}

function CreateSpaceModal({ open, onClose, onCreated }: CreateSpaceModalProps) {
  const titleId = useId();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<SpaceVisibility>('private');
  const [allowMcpWrite, setAllowMcpWrite] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSlug('');
    setName('');
    setDescription('');
    setVisibility('private');
    setAllowMcpWrite(true);
    setError(null);
    setBusy(false);
  }, [open]);

  const trimmedSlug = slug.trim();
  const slugValidation = useMemo(
    () => (trimmedSlug ? validateClientSpaceSlug(trimmedSlug) : null),
    [trimmedSlug],
  );

  const canSubmit = Boolean(trimmedSlug && !slugValidation && name.trim() && !busy);

  async function handleSubmit() {
    const slugErr = validateClientSpaceSlug(slug);
    if (slugErr) {
      setError(slugErr);
      return;
    }
    const cleanName = name.trim();
    if (!cleanName) {
      setError('请输入空间名称');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const created = await createSpace({
        slug: slug.trim(),
        name: cleanName,
        description: description.trim(),
        visibility,
        allowMcpWrite,
      });
      toast.success('知识空间已创建', { description: `${created.name} · ${VISIBILITY_META[created.visibility].zhLabel}` });
      onCreated(created);
      onClose();
    } catch (err) {
      const message = (err as Error).message || '创建空间失败';
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  return (
    <ModalDialog
      labelledBy={titleId}
      className="max-w-[468px]"
      busy={busy}
      onClose={onClose}
      onSubmit={() => void handleSubmit()}
    >
      <div className="mb-5 flex items-start justify-between gap-3">
        <div>
          <h2
            id={titleId}
            className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]"
          >
            新建知识空间
          </h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--lg-text-2)]">
            每个空间拥有独立的文档树、可见性策略与成员角色矩阵。
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭弹窗"
          disabled={busy}
          onClick={onClose}
          className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-3)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
        >
          <X className="h-4 w-4" strokeWidth={1.9} />
        </button>
      </div>

      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          <span>空间 Slug（路由标识）</span>
          <input
            type="text"
            required
            data-autofocus
            maxLength={63}
            value={slug}
            onChange={(event) => {
              setSlug(event.target.value);
              if (error) setError(null);
            }}
            placeholder="engineering-wiki"
            className="lg-input lg-mono"
          />
          {slugValidation ? (
            <span className="text-[11.5px] font-normal text-[var(--lg-red)]">
              {slugValidation}
            </span>
          ) : (
            <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
              1–63 位小写字母、数字或连字符；不可使用 <code className="lg-mono">api</code>、
              <code className="lg-mono">docs</code>、<code className="lg-mono">spaces</code> 等保留词。
            </span>
          )}
        </label>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          <span>空间名称</span>
          <input
            type="text"
            required
            maxLength={80}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            placeholder="研发知识库"
            className="lg-input"
          />
        </label>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          <span>空间简介（可选）</span>
          <input
            type="text"
            maxLength={300}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="架构决策、服务规范与接口文档"
            className="lg-input"
          />
        </label>

        <div className="flex flex-col gap-2">
          <span className="text-[12px] font-medium text-[var(--lg-text)]">默认可见性</span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="选择空间可见性">
            {SPACE_VISIBILITIES.map((vis) => {
              const active = visibility === vis;
              const meta = VISIBILITY_META[vis];
              return (
                <button
                  key={vis}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setVisibility(vis)}
                  className={`flex cursor-pointer flex-col gap-1 rounded-[11px] p-3 text-start transition-all ${
                    active
                      ? 'border-[1.5px] border-[#18181B] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)] dark:border-[#F4F4F5] dark:bg-[var(--lg-surface-elevated)]'
                      : 'border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] hover:border-[var(--lg-border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--lg-text)]">
                      <SpaceVisibilityIcon visibility={vis} className="h-3.5 w-3.5 text-[var(--lg-text-2)]" />
                      <span>{meta.label}</span>
                    </span>
                    <span
                      className={`grid h-4 w-4 place-items-center rounded-full ${
                        active
                          ? 'bg-[#18181B] text-white dark:bg-[#F4F4F5] dark:text-[#090A0D]'
                          : 'border border-black/20 dark:border-white/25'
                      }`}
                    >
                      {active && <Check className="h-2.5 w-2.5" strokeWidth={2.8} />}
                    </span>
                  </div>
                  <span className="text-[11px] leading-snug text-[var(--lg-text-2)]">
                    {meta.zhLabel}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--lg-text)]">允许 MCP 写入</div>
            <div className="text-[11.5px] text-[var(--lg-text-3)]">
              {allowMcpWrite
                ? '持有写权限 Key 的 AI 工具可以修改这个空间，建好后可在空间设置里改。'
                : 'AI 工具只能读这个空间，建好后可在空间设置里改。'}
            </div>
          </div>
          <IOSSwitch
            checked={allowMcpWrite}
            onChange={setAllowMcpWrite}
            label="允许 MCP 写入"
            disabled={busy}
          />
        </div>

        {error && (
          <p className="text-[12px] font-medium text-[var(--lg-red)]" role="alert">
            {error}
          </p>
        )}

        <div className="mt-1 flex items-center justify-end gap-2 border-t border-[var(--lg-hairline)] pt-4">
          <button type="button" disabled={busy} onClick={onClose} className="lg-btn">
            取消
          </button>
          <PrimaryActionButton type="submit" loading={busy} disabled={!canSubmit}>
            <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
            <span>创建空间</span>
          </PrimaryActionButton>
        </div>
      </div>
    </ModalDialog>
  );
}

export interface SpaceSwitcherProps {
  spaces: SpaceNavItem[];
  activeSlug: string;
  canCreateSpace: boolean;
  onSpacesSync?: (spaces: SpaceNavItem[]) => void;
  onSpaceCreated?: (space: SpaceSummary) => void;
  onNavigate?: () => void;
}

export function SpaceSwitcher({
  spaces,
  activeSlug,
  canCreateSpace,
  onSpacesSync,
  onSpaceCreated,
  onNavigate,
}: SpaceSwitcherProps) {
  const router = useRouter();
  const pathname = usePathname();
  const prefersReducedMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const listRef = useRef<Array<HTMLElement | null>>([]);

  const transition = prefersReducedMotion ? { duration: 0.01 } : SWITCHER_SPRING;

  const currentSpace: SpaceNavItem =
    spaces.find((item) => item.slug === activeSlug) ??
    spaces.find((item) => item.slug === DEFAULT_SPACE_SLUG) ??
    spaces[0] ?? {
      id: 'space_main',
      slug: activeSlug || DEFAULT_SPACE_SLUG,
      name: 'Main',
      description: '',
      visibility: 'public',
      allowMcpWrite: true,
      myRole: null,
      canManage: false,
    };
  const selectedIndex = spaces.findIndex((item) => item.slug === currentSpace.slug);
  const settingsIndex = spaces.length;
  const createIndex = spaces.length + (currentSpace.canManage ? 1 : 0);
  listRef.current.length = createIndex + (canCreateSpace ? 1 : 0);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        apply({ rects, elements }) {
          Object.assign(elements.floating.style, {
            minWidth: `${Math.max(rects.reference.width, 224)}px`,
            maxWidth: '280px',
          });
        },
      }),
    ],
  });

  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'menu' });
  const listNavigation = useListNavigation(context, {
    listRef,
    activeIndex,
    selectedIndex: selectedIndex >= 0 ? selectedIndex : null,
    onNavigate: setActiveIndex,
    loop: true,
  });
  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    click,
    dismiss,
    role,
    listNavigation,
  ]);

  // Soft refresh visible spaces when opening the menu so newly changed visibility badges stay live.
  useEffect(() => {
    if (!open || !onSpacesSync) return;
    let active = true;
    fetchSpaces()
      .then((latest) => {
        if (!active || !Array.isArray(latest) || latest.length === 0) return;
        onSpacesSync(
          latest.map((item) => ({
            id: item.id,
            slug: item.slug,
            name: item.name,
            description: item.description,
            visibility: item.visibility,
            allowMcpWrite: item.allowMcpWrite,
            myRole: item.myRole,
            canManage: item.canManage,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [open, onSpacesSync]);

  function handleSelect(targetSlug: string) {
    setOpen(false);
    setRememberedSpace(targetSlug);
    const targetUrl = buildSpaceSwitchUrl(pathname, targetSlug);
    onNavigate?.();
    router.push(targetUrl);
  }

  function handleCreated(created: SpaceSummary) {
    setRememberedSpace(created.slug);
    onSpaceCreated?.(created);
    onNavigate?.();
    router.refresh();
    router.push(`/spaces/${encodeURIComponent(created.slug)}`);
  }

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        aria-label={`切换知识空间，当前为 ${currentSpace.name}（${currentSpace.slug}）`}
        aria-expanded={open}
        aria-haspopup="menu"
        className="mb-2.5 flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-2 py-2 text-start shadow-[var(--lg-shadow-xs)] transition-colors hover:border-[var(--lg-border-strong)] dark:bg-[var(--lg-surface-subtle)]"
        {...getReferenceProps()}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <SpaceVisibilityIcon
            visibility={currentSpace.visibility}
            className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-2)]"
          />
          <span className="min-w-0">
            <span className="block truncate text-[12.5px] font-medium text-[var(--lg-text)]">
              {currentSpace.name || currentSpace.slug}
            </span>
            <span className="lg-mono block truncate !text-[10.5px] text-[var(--lg-text-3)]">
              {currentSpace.slug}
            </span>
          </span>
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)] transition-transform duration-150 ${
              open ? 'rotate-180' : ''
            }`}
            strokeWidth={1.85}
          />
        </span>
        <SpaceVisibilityBadge
          visibility={currentSpace.visibility}
          className="shrink-0 !px-[7px] !py-[1.5px] !text-[10.5px]"
        />
      </button>

      <FloatingPortal>
        <AnimatePresence>
          {open && (
            <FloatingFocusManager context={context} modal={false}>
              <div
                ref={refs.setFloating}
                style={floatingStyles}
                className="z-[65] outline-none"
                {...getFloatingProps()}
              >
                <motion.div
                  initial={{ opacity: 0, y: -4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -3, scale: 0.98 }}
                  transition={transition}
                  className="lg-float !rounded-[16px] p-1.5"
                >
                  <div className="flex max-h-[264px] flex-col gap-0.5 overflow-y-auto">
                    {spaces.map((space, index) => {
                      const isActive = space.slug === currentSpace.slug;
                      return (
                        <button
                          key={space.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isActive}
                          {...getItemProps({
                            ref: (node) => {
                              listRef.current[index] = node;
                            },
                            onClick: () => handleSelect(space.slug),
                          })}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-start outline-none transition-colors focus-visible:bg-[var(--lg-accent-soft)] focus-visible:text-[var(--lg-text)] ${
                            isActive
                              ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-text)]'
                              : 'text-[var(--lg-text-2)] hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <SpaceVisibilityIcon
                              visibility={space.visibility}
                              className={`h-3.5 w-3.5 shrink-0 ${
                                isActive ? 'text-[var(--lg-text)]' : 'text-[var(--lg-text-3)]'
                              }`}
                            />
                            <span className="min-w-0">
                              <span
                                className={`block truncate text-[12.5px] ${
                                  isActive ? 'font-semibold text-[var(--lg-text)]' : 'font-medium'
                                }`}
                              >
                                {space.name || space.slug}
                              </span>
                              <span className="lg-mono block truncate !text-[10.5px] text-[var(--lg-text-3)]">
                                {space.slug}
                              </span>
                            </span>
                            {isActive && (
                              <Check
                                className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text)]"
                                strokeWidth={2.2}
                              />
                            )}
                          </span>
                          <SpaceVisibilityBadge visibility={space.visibility} />
                        </button>
                      );
                    })}
                  </div>

                  {(currentSpace.canManage || canCreateSpace) && (
                    <div className="my-1.5 border-t border-[var(--lg-hairline)]" />
                  )}

                  {currentSpace.canManage && (
                    <button
                      type="button"
                      role="menuitem"
                      {...getItemProps({
                        ref: (node) => {
                          listRef.current[settingsIndex] = node;
                        },
                        onClick: () => {
                          setOpen(false);
                          onNavigate?.();
                          router.push(`/spaces/${encodeURIComponent(currentSpace.slug)}`);
                        },
                      })}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[12.5px] font-medium text-[var(--lg-text-2)] outline-none transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] focus-visible:bg-[var(--lg-accent-soft)] focus-visible:text-[var(--lg-text)]"
                    >
                      <Settings className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span className="truncate">空间设置：{currentSpace.name || currentSpace.slug}</span>
                    </button>
                  )}

                  {canCreateSpace && (
                    <button
                      type="button"
                      role="menuitem"
                      {...getItemProps({
                        ref: (node) => {
                          listRef.current[createIndex] = node;
                        },
                        onClick: () => {
                          const trigger = refs.domReference.current;
                          if (trigger instanceof HTMLElement) trigger.focus();
                          setOpen(false);
                          setCreateOpen(true);
                        },
                      })}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[12.5px] font-medium text-[var(--lg-text-2)] outline-none transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] focus-visible:bg-[var(--lg-accent-soft)] focus-visible:text-[var(--lg-text)]"
                    >
                      <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      <span>新建知识空间</span>
                    </button>
                  )}
                </motion.div>
              </div>
            </FloatingFocusManager>
          )}
        </AnimatePresence>
      </FloatingPortal>

      <CreateSpaceModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
      />
    </>
  );
}
