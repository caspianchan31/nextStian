'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { draggable, dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import {
  attachInstruction,
  extractInstruction,
  type Instruction,
} from '@atlaskit/pragmatic-drag-and-drop-hitbox/list-item';
import {
  canDragTreePage,
  planRootDrop,
  planTreeDrop,
  type PageLeaf,
  type TreeDropOperation,
  type TreeDropPlan,
  type TreeIndex,
} from '@/lib/client/page-tree';

const PAGE_DRAG = 'nextstian-page';
const OPERATIONS: TreeDropOperation[] = ['reorder-before', 'reorder-after', 'combine'];

type PageTreeDnd = {
  /** Off for readers without write access, on touch screens and in the mobile drawer. */
  dragEnabled: boolean;
  space: string;
  index: TreeIndex;
  draggingId: string | null;
  setDraggingId: (id: string | null) => void;
  onDrop: (source: PageLeaf, plan: TreeDropPlan) => void;
};

const PageTreeDndContext = createContext<PageTreeDnd | null>(null);

export function usePageTreeDnd() {
  return useContext(PageTreeDndContext);
}

/** Mice and trackpads only: a long press on a phone must keep opening the link. */
export function useFinePointer() {
  const [fine, setFine] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(hover: hover) and (pointer: fine)');
    const update = () => setFine(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return fine;
}

export function PageTreeDndProvider({
  space,
  index,
  canWrite,
  onDrop,
  children,
}: {
  space: string;
  index: TreeIndex;
  canWrite: boolean;
  onDrop: (source: PageLeaf, plan: TreeDropPlan) => void;
  children: ReactNode;
}) {
  const finePointer = useFinePointer();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  return (
    <PageTreeDndContext
      value={{ dragEnabled: canWrite && finePointer, space, index, draggingId, setDraggingId, onDrop }}
    >
      {children}
    </PageTreeDndContext>
  );
}

/** Keeps the menu steps but turns dragging off, for the mobile drawer. */
export function PageTreeDragOff({ children }: { children: ReactNode }) {
  const dnd = usePageTreeDnd();
  return <PageTreeDndContext value={dnd && { ...dnd, dragEnabled: false }}>{children}</PageTreeDndContext>;
}

function sourceId(data: Record<string | symbol, unknown>, space: string): string | null {
  return data.type === PAGE_DRAG && data.space === space && typeof data.id === 'string' ? data.id : null;
}

/** Wires one sidebar row: the link can be picked up, the row accepts drops above, below and onto it. */
export function usePageTreeRow(rowKey: string, anchor: PageLeaf | undefined) {
  const dnd = usePageTreeDnd();
  const latest = useRef(dnd);
  latest.current = dnd;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<HTMLAnchorElement | null>(null);
  const [instruction, setInstruction] = useState<Instruction | null>(null);
  const enabled = Boolean(dnd?.dragEnabled);
  const space = dnd?.space ?? '';
  const dragId = anchor && canDragTreePage(anchor) ? anchor.id! : null;

  useEffect(() => {
    const row = rowRef.current;
    if (!enabled || !row) return;
    const cleanups = [
      dropTargetForElements({
        element: row,
        canDrop: ({ source }) => sourceId(source.data, space) !== null,
        getData: ({ input, element, source }) => {
          const id = sourceId(source.data, space);
          const index = latest.current?.index;
          const operations = Object.fromEntries(
            OPERATIONS.map((operation) => [
              operation,
              id && index && planTreeDrop(index, id, rowKey, operation) ? 'available' : 'not-available',
            ]),
          );
          return attachInstruction({ rowKey }, { input, element, operations });
        },
        onDrag: ({ self }) => {
          const next = extractInstruction(self.data);
          setInstruction((current) =>
            current?.operation === next?.operation && current?.blocked === next?.blocked ? current : next,
          );
        },
        onDragLeave: () => setInstruction(null),
        onDrop: ({ self, source }) => {
          setInstruction(null);
          const id = sourceId(source.data, space);
          const next = extractInstruction(self.data);
          const current = latest.current;
          if (!id || !next || next.blocked || !current) return;
          const plan = planTreeDrop(current.index, id, rowKey, next.operation);
          const page = current.index.byAnchor.get(id)?.anchor;
          if (plan && page) current.onDrop(page, plan);
        },
      }),
    ];
    const handle = handleRef.current;
    if (dragId && handle) {
      cleanups.push(
        draggable({
          element: handle,
          getInitialData: () => ({ type: PAGE_DRAG, space, id: dragId }),
          onDragStart: () => latest.current?.setDraggingId(dragId),
          onDrop: () => latest.current?.setDraggingId(null),
        }),
      );
    }
    return combine(...cleanups);
  }, [dragId, enabled, rowKey, space]);

  return { rowRef, handleRef, instruction: enabled ? instruction : null };
}

/** The "页面" heading: dropping there moves the page to the end of the space root. */
export function usePageTreeRootDrop() {
  const dnd = usePageTreeDnd();
  const latest = useRef(dnd);
  latest.current = dnd;
  const ref = useRef<HTMLDivElement | null>(null);
  const [over, setOver] = useState(false);
  const enabled = Boolean(dnd?.dragEnabled);
  const space = dnd?.space ?? '';

  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => {
        const id = sourceId(source.data, space);
        const index = latest.current?.index;
        return Boolean(id && index && planRootDrop(index, id));
      },
      onDragEnter: () => setOver(true),
      onDragLeave: () => setOver(false),
      onDrop: ({ source }) => {
        setOver(false);
        const id = sourceId(source.data, space);
        const current = latest.current;
        if (!id || !current) return;
        const plan = planRootDrop(current.index, id);
        const page = current.index.byAnchor.get(id)?.anchor;
        if (plan && page) current.onDrop(page, plan);
      },
    });
  }, [enabled, space]);

  return { ref, over, dragging: enabled && dnd?.draggingId != null };
}

/** Scrolls the tree while a page is dragged near its top or bottom edge. */
export function usePageTreeAutoScroll() {
  const enabled = Boolean(usePageTreeDnd()?.dragEnabled);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    return autoScrollForElements({ element, canScroll: ({ source }) => source.data.type === PAGE_DRAG });
  }, [enabled]);
  return ref;
}

export function TreeDropIndicator({ instruction }: { instruction: Instruction | null }) {
  if (!instruction || instruction.blocked) return null;
  if (instruction.operation === 'combine') {
    return (
      <span
        aria-hidden="true"
        data-drop-indicator="combine"
        className="pointer-events-none absolute inset-0 rounded-lg bg-[var(--lg-accent-soft)] ring-2 ring-inset ring-[var(--lg-ink)]"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      data-drop-indicator={instruction.operation}
      className={`pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-[var(--lg-ink)] ${
        instruction.operation === 'reorder-before' ? '-top-px' : '-bottom-px'
      }`}
    />
  );
}
