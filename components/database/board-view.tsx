'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { draggable, dropTargetForElements, monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { attachClosestEdge, extractClosestEdge, type Edge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge';
import { useFinePointer } from '@/components/page-tree-dnd';
import type { DatabaseRowInfo } from '@/lib/docs/database';
import type { DatabaseProperty } from '@/lib/docs/database-schema';
import { valueText } from './format';

const CARD_DRAG = 'nextstian-database-card';

/** A column of a board: one option of the select property, or `null` for cards without one. */
export type BoardGroup = string | null;

/** Cards whose value is missing or no longer an option sit in the "未设置" column. */
export function boardGroupOf(row: DatabaseRowInfo, property: DatabaseProperty): BoardGroup {
  const value = row.properties[property.key];
  return typeof value === 'string' && (property.options ?? []).includes(value) ? value : null;
}

/** The IDs of `group` after the card `id` is put at `index` among its other cards. */
export function planBoardMove(
  rows: DatabaseRowInfo[],
  property: DatabaseProperty,
  id: string,
  group: BoardGroup,
  index: number,
): string[] {
  const others = rows.filter((row) => row.docId !== id && boardGroupOf(row, property) === group).map((row) => row.docId);
  const at = Math.max(0, Math.min(index, others.length));
  return [...others.slice(0, at), id, ...others.slice(at)];
}

interface CardData {
  type: typeof CARD_DRAG;
  board: string;
  id: string;
  group: BoardGroup;
  canEdit: boolean;
}

function cardData(data: Record<string | symbol, unknown>, board: string): CardData | null {
  return data.type === CARD_DRAG && data.board === board && typeof data.id === 'string' ? (data as unknown as CardData) : null;
}

/** A card may land in another column only if its row is editable, and in its own only if the order is manual. */
function accepts(card: CardData | null, group: BoardGroup, canReorder: boolean): boolean {
  if (!card) return false;
  return card.group !== group ? card.canEdit : canReorder;
}

type MoveHandler = (row: DatabaseRowInfo, group: BoardGroup, order: string[]) => void;

function BoardCard({
  board,
  row,
  group,
  property,
  cardProperties,
  dragOn,
  canReorder,
  onSelect,
}: {
  board: string;
  row: DatabaseRowInfo;
  group: BoardGroup;
  property: DatabaseProperty;
  cardProperties: DatabaseProperty[];
  dragOn: boolean;
  canReorder: boolean;
  onSelect: (group: BoardGroup) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState<Edge | null>(null);
  const [dragging, setDragging] = useState(false);
  const canDrag = dragOn && (row.canEdit || canReorder);

  useEffect(() => {
    const element = ref.current;
    if (!dragOn || !element) return;
    const cleanups = [
      dropTargetForElements({
        element,
        canDrop: ({ source }) => {
          const card = cardData(source.data, board);
          return Boolean(card && card.id !== row.docId && accepts(card, group, canReorder));
        },
        getData: ({ input, element: target }) =>
          attachClosestEdge({ kind: 'card', id: row.docId, group }, { input, element: target, allowedEdges: ['top', 'bottom'] }),
        onDrag: ({ self }) => setEdge(extractClosestEdge(self.data)),
        onDragLeave: () => setEdge(null),
        onDrop: () => setEdge(null),
      }),
    ];
    if (canDrag) {
      cleanups.push(
        draggable({
          element,
          getInitialData: () => ({ type: CARD_DRAG, board, id: row.docId, group, canEdit: row.canEdit }),
          onDragStart: () => setDragging(true),
          onDrop: () => setDragging(false),
        }),
      );
    }
    return combine(...cleanups);
  }, [board, canDrag, canReorder, dragOn, group, row.canEdit, row.docId]);

  const shown = cardProperties.filter((item) => item.key !== property.key && valueText(row.properties[item.key]) !== '');
  return (
    <div
      ref={ref}
      data-board-card={row.docId}
      className={`relative rounded-xl border border-[var(--lg-border)] bg-[var(--lg-glass)] p-2.5 ${canDrag ? 'cursor-grab' : ''} ${
        dragging ? 'opacity-40' : ''
      }`}
    >
      {edge && (
        <span
          aria-hidden="true"
          data-drop-indicator={edge}
          className={`pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-[var(--lg-ink)] ${edge === 'top' ? '-top-[5px]' : '-bottom-[5px]'}`}
        />
      )}
      <Link
        href={row.url}
        draggable={false}
        className="block text-[13px] font-medium text-[var(--lg-text)] [overflow-wrap:anywhere] hover:underline"
      >
        {row.title}
      </Link>
      {shown.length > 0 && (
        <dl className="mt-1.5 flex flex-col gap-0.5 text-[11.5px]">
          {shown.map((item) => (
            <div key={item.key} className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-[var(--lg-text-3)]">{item.name}</dt>
              <dd className="min-w-0 truncate text-[var(--lg-text-2)]">{valueText(row.properties[item.key])}</dd>
            </div>
          ))}
        </dl>
      )}
      {row.canEdit && (
        <select
          aria-label={property.name}
          className="lg-input mt-2 !h-7 !w-auto max-w-full !px-1.5 !text-[11.5px]"
          value={group ?? ''}
          onChange={(event) => onSelect(event.target.value || null)}
        >
          <option value="">未设置</option>
          {(property.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function BoardColumn({
  board,
  group,
  label,
  children,
  count,
  dragOn,
  canReorder,
}: {
  board: string;
  group: BoardGroup;
  label: string;
  children: ReactNode;
  count: number;
  dragOn: boolean;
  canReorder: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!dragOn || !element) return;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => accepts(cardData(source.data, board), group, canReorder),
      getData: () => ({ kind: 'column', group }),
      onDragEnter: () => setOver(true),
      onDragLeave: () => setOver(false),
      onDrop: () => setOver(false),
    });
  }, [board, canReorder, dragOn, group]);

  return (
    <section
      aria-label={`${label}（${count}）`}
      data-board-column={group ?? ''}
      className="flex w-[min(272px,78vw)] shrink-0 snap-start flex-col rounded-xl bg-[var(--lg-surface-subtle)] p-2"
    >
      <header className="mb-2 flex items-center justify-between gap-2 px-1 text-[12px] font-semibold text-[var(--lg-text-2)]">
        <span className="min-w-0 truncate">{label}</span>
        <span className="tabular-nums text-[var(--lg-text-3)]">{count}</span>
      </header>
      <div
        ref={ref}
        className={`flex min-h-16 flex-1 flex-col gap-2.5 rounded-lg ${over ? 'ring-2 ring-inset ring-[var(--lg-ink)]' : ''}`}
      >
        {children}
      </div>
    </section>
  );
}

/**
 * Rows as cards in one column per option of a select property. Dragging a card to another
 * column changes its value; dragging inside a column changes the manual order. Phones and
 * keyboards use the select on each card instead.
 */
export function BoardView({
  rows,
  property,
  cardProperties,
  canReorder,
  onMove,
}: {
  rows: DatabaseRowInfo[];
  property: DatabaseProperty;
  cardProperties: DatabaseProperty[];
  /** The reader may save the view and it has no sort, so the order inside a column is manual. */
  canReorder: boolean;
  onMove: MoveHandler;
}) {
  const board = useId();
  const dragOn = useFinePointer();
  const scroller = useRef<HTMLDivElement>(null);
  const latest = useRef({ rows, property, canReorder, onMove });
  latest.current = { rows, property, canReorder, onMove };

  useEffect(() => {
    if (!dragOn) return;
    const cleanups = [
      monitorForElements({
        canMonitor: ({ source }) => cardData(source.data, board) !== null,
        onDrop: ({ source, location }) => {
          const card = cardData(source.data, board);
          const target = location.current.dropTargets[0];
          const current = latest.current;
          if (!card || !target) return;
          const row = current.rows.find((item) => item.docId === card.id);
          const group = (target.data.group ?? null) as BoardGroup;
          if (!row || !accepts(card, group, current.canReorder)) return;
          const others = current.rows.filter((item) => item.docId !== card.id && boardGroupOf(item, current.property) === group);
          let index = others.length;
          if (target.data.kind === 'card') {
            const at = others.findIndex((item) => item.docId === target.data.id);
            if (at >= 0) index = at + (extractClosestEdge(target.data) === 'bottom' ? 1 : 0);
          }
          const order = planBoardMove(current.rows, current.property, card.id, group, index);
          const before = current.rows.filter((item) => boardGroupOf(item, current.property) === group).map((item) => item.docId);
          if (group === card.group && order.join('\n') === before.join('\n')) return;
          current.onMove(row, group, order);
        },
      }),
    ];
    if (scroller.current) {
      cleanups.push(
        autoScrollForElements({ element: scroller.current, canScroll: ({ source }) => cardData(source.data, board) !== null }),
      );
    }
    return combine(...cleanups);
  }, [board, dragOn]);

  const groups: BoardGroup[] = [...(property.options ?? []), null];
  return (
    <div ref={scroller} data-board className="flex snap-x gap-3 overflow-x-auto pb-2">
      {groups.map((group) => {
        const cards = rows.filter((row) => boardGroupOf(row, property) === group);
        return (
          <BoardColumn
            key={group ?? ''}
            board={board}
            group={group}
            label={group ?? '未设置'}
            count={cards.length}
            dragOn={dragOn}
            canReorder={canReorder}
          >
            {cards.map((row) => (
              <BoardCard
                key={row.docId}
                board={board}
                row={row}
                group={group}
                property={property}
                cardProperties={cardProperties}
                dragOn={dragOn}
                canReorder={canReorder}
                onSelect={(next) => {
                  if (next === group) return;
                  onMove(row, next, planBoardMove(rows, property, row.docId, next, Number.POSITIVE_INFINITY));
                }}
              />
            ))}
            {cards.length === 0 && <span className="px-1 py-3 text-center text-[11.5px] text-[var(--lg-text-3)]">没有卡片</span>}
          </BoardColumn>
        );
      })}
    </div>
  );
}
