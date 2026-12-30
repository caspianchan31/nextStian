'use client';

import { useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  size,
  useDismiss,
  useFloating,
  useInteractions,
  useListNavigation,
} from '@floating-ui/react';
import { AtSign } from 'lucide-react';
import { toast } from 'sonner';
import { collabErrorMessage, postComment } from '@/lib/client/collab';
import { COMMENT_MAX_LENGTH, MENTION_MAX, type Person } from '@/lib/collab/types';
import { PrimaryActionButton } from '../ui/liquid-primitives';
import { useRequestId } from './shared';

/** The picked people whose `@name` is still in the text. Longer names claim their match first. */
function mentionedIds(body: string, picked: Person[]): string[] {
  let rest = body;
  const ids: string[] = [];
  for (const person of [...picked].sort((left, right) => right.name.length - left.name.length)) {
    const token = `@${person.name}`;
    if (!rest.includes(token)) continue;
    rest = rest.split(token).join(' ');
    ids.push(person.id);
  }
  return ids;
}

export function CommentComposer({
  documentId,
  threadId,
  people,
  placeholder,
  submitLabel,
  autoFocus = false,
  onPosted,
  onCancel,
}: {
  documentId: string;
  threadId?: string;
  people: Person[];
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  onPosted: () => Promise<void> | void;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState('');
  const [picked, setPicked] = useState<Person[]>([]);
  /** Text typed after the `@` before the caret, or null when the list is closed. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const options = useRef<(HTMLButtonElement | null)[]>([]);
  const listId = useId();
  const requestId = useRequestId();

  const matches =
    query === null
      ? []
      : people.filter((person) => person.name.toLowerCase().includes(query.toLowerCase())).slice(0, 8);

  const { refs, floatingStyles, context } = useFloating<HTMLTextAreaElement>({
    open: query !== null,
    onOpenChange: (open) => {
      if (!open) setQuery(null);
    },
    placement: 'bottom-start',
    middleware: [
      offset(4),
      flip({ padding: 8 }),
      size({
        padding: 8,
        apply({ rects, availableHeight, elements }) {
          Object.assign(elements.floating.style, {
            width: `${rects.reference.width}px`,
            maxHeight: `${Math.min(176, availableHeight)}px`,
          });
        },
      }),
    ],
    whileElementsMounted: autoUpdate,
  });
  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    useListNavigation(context, {
      listRef: options,
      activeIndex: active,
      onNavigate: (index) => setActive(index ?? 0),
      virtual: true,
      loop: true,
      openOnArrowKeyDown: false,
      focusItemOnOpen: false,
    }),
    useDismiss(context),
  ]);

  function track(value: string, caret: number) {
    const match = /@([^\s@]{0,30})$/.exec(value.slice(0, caret));
    setQuery(match ? match[1] : null);
    setActive(0);
  }

  function replaceBeforeCaret(pattern: RegExp, text: string) {
    const caret = field.current?.selectionStart ?? body.length;
    const head = body.slice(0, caret).replace(pattern, () => text);
    const next = head + body.slice(caret);
    setBody(next);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(head.length, head.length);
    });
    return { next, caret: head.length };
  }

  function pick(person: Person) {
    replaceBeforeCaret(/@[^\s@]{0,30}$/, `@${person.name} `);
    setPicked((current) => (current.some((item) => item.id === person.id) ? current : [...current, person]));
    setQuery(null);
  }

  function openPicker() {
    const { next, caret } = replaceBeforeCaret(/$/, '@');
    track(next, caret);
  }

  async function submit() {
    const text = body.trim();
    if (!text || busy) return;
    const mentions = mentionedIds(text, picked);
    if (mentions.length > MENTION_MAX) {
      toast.error(`一条评论最多提及 ${MENTION_MAX} 人`);
      return;
    }
    setBusy(true);
    try {
      const payload = { documentId, body: text, mentions, ...(threadId ? { threadId } : {}) };
      await postComment({ ...payload, requestId: requestId.for(payload) });
      requestId.done();
      setBody('');
      setPicked([]);
      setQuery(null);
      toast.success(threadId ? '回复已发布' : '评论已发布');
      await onPosted();
    } catch (error) {
      toast.error('发布失败，内容已保留', { description: collabErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  /** Arrow keys and Escape come from floating-ui; only picking and sending are handled here. */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (matches.length > 0 && (event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      pick(matches[active] ?? matches[0]);
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <textarea
        {...getReferenceProps({ onKeyDown })}
        ref={(node) => {
          field.current = node;
          refs.setReference(node);
        }}
        aria-label={submitLabel}
        aria-autocomplete="list"
        aria-controls={query !== null ? listId : undefined}
        className="lg-input min-h-[84px] resize-y leading-relaxed max-sm:!text-[16px]"
        value={body}
        maxLength={COMMENT_MAX_LENGTH}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(event) => {
          setBody(event.target.value);
          track(event.target.value, event.target.selectionStart);
        }}
      />
      {query !== null && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            {...getFloatingProps()}
            id={listId}
            role="listbox"
            aria-label="选择要提及的成员"
            className="z-[65] flex flex-col overflow-y-auto rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-1 shadow-[var(--lg-shadow-xs)]"
          >
            {matches.length === 0 ? (
              <span className="px-2.5 py-2 text-[12px] text-[var(--lg-text-3)]">没有匹配的成员</span>
            ) : (
              matches.map((person, index) => (
                <button
                  key={person.id}
                  id={`${listId}-option-${index}`}
                  ref={(node) => {
                    options.current[index] = node;
                  }}
                  type="button"
                  tabIndex={-1}
                  {...getItemProps({
                    onMouseDown: (event) => event.preventDefault(),
                    onClick: () => pick(person),
                  })}
                  role="option"
                  aria-selected={index === active}
                  className={`min-h-10 shrink-0 truncate rounded-lg px-2.5 text-start text-[13px] text-[var(--lg-text)] hover:bg-[var(--lg-accent-soft)] ${
                    index === active ? 'bg-[var(--lg-accent-soft)]' : ''
                  }`}
                >
                  {person.name}
                </button>
              ))
            )}
          </div>
        </FloatingPortal>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="lg-btn" onClick={openPicker} disabled={people.length === 0}>
          <AtSign className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>提及</span>
        </button>
        <span className="ms-auto flex gap-2">
          {onCancel && (
            <button type="button" className="lg-btn" onClick={onCancel} disabled={busy}>
              取消
            </button>
          )}
          <PrimaryActionButton onClick={() => void submit()} loading={busy} disabled={!body.trim()}>
            {submitLabel}
          </PrimaryActionButton>
        </span>
      </div>
    </div>
  );
}
