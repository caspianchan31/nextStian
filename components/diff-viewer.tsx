'use client';

import { useEffect, useMemo, useState } from 'react';
import { structuredPatch } from 'diff';

export type DiffViewMode = 'split' | 'unified';

/** Unchanged lines kept around each change; longer unchanged runs fold away. */
const CONTEXT_LINES = 3;
/** Shorter unchanged runs are shown, since a fold row would take as much room. */
const MIN_FOLD_LINES = 4;

interface SplitRow {
  leftNum: number | null;
  leftText: string | null;
  leftType: 'context' | 'removed' | 'empty';
  rightNum: number | null;
  rightText: string | null;
  rightType: 'context' | 'added' | 'empty';
}

interface UnifiedRow {
  oldNum: number | null;
  newNum: number | null;
  type: 'context' | 'removed' | 'added';
  text: string;
}

/** Unchanged lines hidden between two changes, shown again on request. */
interface Fold {
  kind: 'fold';
  id: number;
  oldStart: number;
  newStart: number;
  lines: string[];
}

type Item<Row> = Row | Fold;

interface DiffModel {
  splitItems: Item<SplitRow>[];
  unifiedItems: Item<UnifiedRow>[];
  addedCount: number;
  removedCount: number;
}

function isFold<Row>(item: Item<Row>): item is Fold {
  return (item as Fold).kind === 'fold';
}

function splitLines(value: string): string[] {
  if (!value) return [];
  const lines = value.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function contextSplitRow(oldNum: number, newNum: number, text: string): SplitRow {
  return { leftNum: oldNum, leftText: text, leftType: 'context', rightNum: newNum, rightText: text, rightType: 'context' };
}

function contextUnifiedRow(oldNum: number, newNum: number, text: string): UnifiedRow {
  return { oldNum, newNum, type: 'context', text };
}

/** The hidden lines of a fold, as the rows they stand for. */
function unfold<Row>(fold: Fold, row: (oldNum: number, newNum: number, text: string) => Row): Row[] {
  return fold.lines.map((text, index) => row(fold.oldStart + index, fold.newStart + index, text));
}

/**
 * Hunks from `structuredPatch` with a few lines of context. The unchanged lines between them
 * become folds; a removed run followed by an added run pairs up line by line in the split view.
 */
export function buildDiffModel(original: string, proposed: string): DiffModel {
  const before = original.replace(/\r\n/g, '\n');
  const after = proposed.replace(/\r\n/g, '\n');
  const oldLines = splitLines(before);
  const { hunks } = structuredPatch('', '', before, after, '', '', { context: CONTEXT_LINES });
  const splitItems: Item<SplitRow>[] = [];
  const unifiedItems: Item<UnifiedRow>[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let oldLine = 1;
  let newLine = 1;

  const gap = (count: number) => {
    if (count <= 0) return;
    const fold: Fold = { kind: 'fold', id: oldLine, oldStart: oldLine, newStart: newLine, lines: oldLines.slice(oldLine - 1, oldLine - 1 + count) };
    if (count < MIN_FOLD_LINES) {
      splitItems.push(...unfold(fold, contextSplitRow));
      unifiedItems.push(...unfold(fold, contextUnifiedRow));
    } else {
      splitItems.push(fold);
      unifiedItems.push(fold);
    }
    oldLine += count;
    newLine += count;
  };

  let removed: Array<{ num: number; text: string }> = [];
  let added: Array<{ num: number; text: string }> = [];
  const pair = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index += 1) {
      const left = removed[index];
      const right = added[index];
      splitItems.push({
        leftNum: left?.num ?? null,
        leftText: left?.text ?? null,
        leftType: left ? 'removed' : 'empty',
        rightNum: right?.num ?? null,
        rightText: right?.text ?? null,
        rightType: right ? 'added' : 'empty',
      });
    }
    removed = [];
    added = [];
  };

  for (const hunk of hunks) {
    /* An empty side names the line before the change. */
    gap((hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart) - oldLine);
    for (const line of hunk.lines) {
      const marker = line[0];
      const text = line.slice(1);
      if (marker === '-') {
        if (added.length > 0) pair();
        removed.push({ num: oldLine, text });
        unifiedItems.push({ oldNum: oldLine, newNum: null, type: 'removed', text });
        oldLine += 1;
        removedCount += 1;
      } else if (marker === '+') {
        added.push({ num: newLine, text });
        unifiedItems.push({ oldNum: null, newNum: newLine, type: 'added', text });
        newLine += 1;
        addedCount += 1;
      } else if (marker === ' ') {
        pair();
        splitItems.push(contextSplitRow(oldLine, newLine, text));
        unifiedItems.push(contextUnifiedRow(oldLine, newLine, text));
        oldLine += 1;
        newLine += 1;
      }
    }
    pair();
  }
  if (hunks.length > 0) gap(oldLines.length - oldLine + 1);

  return { splitItems, unifiedItems, addedCount, removedCount };
}

function FoldRow({ fold, onOpen }: { fold: Fold; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-2 border-y border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-4 py-1 text-start font-sans text-[11.5px] text-[var(--lg-text-3)] transition-colors hover:text-[var(--lg-text)] focus-visible:text-[var(--lg-text)]"
    >
      <span aria-hidden>⋯</span>
      <span>展开 {fold.lines.length} 行未改动的内容</span>
    </button>
  );
}

const NO_FOLDS_OPEN: ReadonlySet<number> = new Set();

export function DiffViewer({
  original,
  proposed,
  originalLabel,
  proposedLabel,
  mode = 'split',
}: {
  original: string;
  proposed: string;
  originalLabel: string;
  proposedLabel: string;
  mode?: DiffViewMode;
}) {
  const [isNarrow, setIsNarrow] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => setIsNarrow(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const effectiveMode: DiffViewMode = isNarrow ? 'unified' : mode;
  const model = useMemo(() => buildDiffModel(original, proposed), [original, proposed]);
  const { addedCount, removedCount } = model;
  /* Folds opened for another pair of texts close again. */
  const [opened, setOpened] = useState<{ model: DiffModel; ids: ReadonlySet<number> } | null>(null);
  const openIds = opened?.model === model ? opened.ids : NO_FOLDS_OPEN;
  const openFold = (id: number) => setOpened({ model, ids: new Set(openIds).add(id) });
  const expand = <Row,>(items: Item<Row>[], row: (oldNum: number, newNum: number, text: string) => Row) =>
    items.flatMap((item) => (isFold(item) && openIds.has(item.id) ? unfold(item, row) : [item]));

  if (model.splitItems.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-[var(--lg-text-3)]">
        暂无内容差异
      </div>
    );
  }

  if (effectiveMode === 'unified') {
    const unifiedRows = expand(model.unifiedItems, contextUnifiedRow);
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Unified Column Header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-4 py-2 text-[12px]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[var(--lg-text-2)]">
            <span className="truncate font-medium text-[var(--lg-text)]">{originalLabel}</span>
            <span className="text-[var(--lg-text-3)]">→</span>
            <span className="truncate font-medium text-[var(--lg-text)]">{proposedLabel}</span>
          </div>
          <div className="lg-mono flex shrink-0 items-center gap-2 text-[11.5px] tabular-nums">
            <span className="text-[#15803D] dark:text-[#4ADE80]">+{addedCount}</span>
            <span className="text-[#DC2626] dark:text-[#F87171]">-{removedCount}</span>
          </div>
        </div>

        {/* Unified Diff Rows */}
        <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-[var(--lg-sheet)]">
          <div className="lg-mono min-w-full py-1.5 text-[12px] leading-[1.7] tabular-nums">
            {unifiedRows.map((row, idx) => {
              if (isFold(row)) return <FoldRow key={`fold-${row.id}`} fold={row} onOpen={() => openFold(row.id)} />;
              const rowBg =
                row.type === 'removed'
                  ? 'bg-[#FEF2F2] text-[#991B1B] dark:bg-rose-500/12 dark:text-rose-200'
                  : row.type === 'added'
                    ? 'bg-[#ECFDF5] text-[#166534] dark:bg-emerald-500/12 dark:text-emerald-200'
                    : 'text-[var(--lg-text)]';
              const markerColor =
                row.type === 'removed'
                  ? 'text-[#DC2626] dark:text-[#F87171]'
                  : row.type === 'added'
                    ? 'text-[#16A34A] dark:text-[#4ADE80]'
                    : 'text-transparent';
              const marker = row.type === 'removed' ? '-' : row.type === 'added' ? '+' : ' ';

              return (
                <div key={idx} className={`grid grid-cols-[38px_38px_18px_minmax(0,1fr)] ${rowBg}`}>
                  <span className="select-none pe-2 text-end text-[11px] text-[var(--lg-text-3)]">
                    {row.oldNum ?? ''}
                  </span>
                  <span className="select-none pe-2 text-end text-[11px] text-[var(--lg-text-3)]">
                    {row.newNum ?? ''}
                  </span>
                  <span className={`select-none text-center font-semibold ${markerColor}`}>
                    {marker}
                  </span>
                  <span className="whitespace-pre-wrap break-words pe-4">
                    {row.text === '' ? '\u00A0' : row.text}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  const splitRows = expand(model.splitItems, contextSplitRow);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Side-by-Side Header matching Screen C */}
      <div className="grid shrink-0 grid-cols-2 divide-x divide-[var(--lg-hairline)] border-b border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] text-[12px]">
        <div className="flex min-w-0 items-center justify-between gap-2 px-4 py-2">
          <span className="truncate font-semibold text-[var(--lg-text)]">{originalLabel}</span>
          <span className="lg-mono shrink-0 text-[11px] text-[#DC2626] tabular-nums dark:text-[#F87171]">
            -{removedCount}
          </span>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 px-4 py-2">
          <span className="truncate font-semibold text-[var(--lg-text)]">{proposedLabel}</span>
          <span className="lg-mono shrink-0 text-[11px] text-[#15803D] tabular-nums dark:text-[#4ADE80]">
            +{addedCount}
          </span>
        </div>
      </div>

      {/* Locked Row-by-Row Side-by-Side Diff */}
      <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-[var(--lg-sheet)]">
        <div className="lg-mono min-w-full py-1.5 text-[12px] leading-[1.72] tabular-nums">
          {splitRows.map((row, idx) => {
            if (isFold(row)) return <FoldRow key={`fold-${row.id}`} fold={row} onOpen={() => openFold(row.id)} />;
            const leftBg =
              row.leftType === 'removed'
                ? 'bg-[#FEF2F2] text-[#991B1B] dark:bg-rose-500/12 dark:text-rose-200'
                : row.leftType === 'empty'
                  ? 'bg-[var(--lg-surface-subtle)]/55 text-transparent'
                  : 'text-[var(--lg-text)]';
            const rightBg =
              row.rightType === 'added'
                ? 'bg-[#ECFDF5] text-[#166534] dark:bg-emerald-500/12 dark:text-emerald-200'
                : row.rightType === 'empty'
                  ? 'bg-[var(--lg-surface-subtle)]/55 text-transparent'
                  : 'text-[var(--lg-text)]';

            return (
              <div key={idx} className="grid grid-cols-2 divide-x divide-[var(--lg-hairline)]">
                {/* Left cell: Original */}
                <div className={`grid min-w-0 grid-cols-[40px_18px_minmax(0,1fr)] ${leftBg}`}>
                  <span className="select-none pe-2 text-end text-[11px] text-[var(--lg-text-3)]">
                    {row.leftNum ?? ''}
                  </span>
                  <span
                    className={`select-none text-center font-semibold ${
                      row.leftType === 'removed'
                        ? 'text-[#DC2626] dark:text-[#F87171]'
                        : 'text-transparent'
                    }`}
                  >
                    {row.leftType === 'removed' ? '-' : ' '}
                  </span>
                  <span className="whitespace-pre-wrap break-words pe-3.5">
                    {row.leftText === null || row.leftText === '' ? '\u00A0' : row.leftText}
                  </span>
                </div>

                {/* Right cell: Proposed */}
                <div className={`grid min-w-0 grid-cols-[40px_18px_minmax(0,1fr)] ${rightBg}`}>
                  <span className="select-none pe-2 text-end text-[11px] text-[var(--lg-text-3)]">
                    {row.rightNum ?? ''}
                  </span>
                  <span
                    className={`select-none text-center font-semibold ${
                      row.rightType === 'added'
                        ? 'text-[#16A34A] dark:text-[#4ADE80]'
                        : 'text-transparent'
                    }`}
                  >
                    {row.rightType === 'added' ? '+' : ' '}
                  </span>
                  <span className="whitespace-pre-wrap break-words pe-3.5">
                    {row.rightText === null || row.rightText === '' ? '\u00A0' : row.rightText}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
