'use client';

import { useEffect, useMemo, useState } from 'react';
import { diffLines, type Change } from 'diff';

export type DiffViewMode = 'split' | 'unified';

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

function splitChangeLines(value: string): string[] {
  if (!value) return [];
  const normalized = value.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function buildDiffModel(original: string, proposed: string): {
  splitRows: SplitRow[];
  unifiedRows: UnifiedRow[];
  addedCount: number;
  removedCount: number;
} {
  const changes: Change[] = diffLines(original, proposed);
  const splitRows: SplitRow[] = [];
  const unifiedRows: UnifiedRow[] = [];

  let oldLine = 1;
  let newLine = 1;
  let addedCount = 0;
  let removedCount = 0;

  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i];
    const lines = splitChangeLines(part.value);

    if (part.removed) {
      const next = changes[i + 1];
      if (next && next.added) {
        const addedLines = splitChangeLines(next.value);
        const maxLen = Math.max(lines.length, addedLines.length);

        for (const text of lines) {
          unifiedRows.push({ oldNum: oldLine, newNum: null, type: 'removed', text });
          oldLine += 1;
          removedCount += 1;
        }
        for (const text of addedLines) {
          unifiedRows.push({ oldNum: null, newNum: newLine, type: 'added', text });
          newLine += 1;
          addedCount += 1;
        }

        // Rewind counters for split pairing
        let pairOld = oldLine - lines.length;
        let pairNew = newLine - addedLines.length;
        for (let k = 0; k < maxLen; k += 1) {
          const hasLeft = k < lines.length;
          const hasRight = k < addedLines.length;
          splitRows.push({
            leftNum: hasLeft ? pairOld++ : null,
            leftText: hasLeft ? lines[k] : null,
            leftType: hasLeft ? 'removed' : 'empty',
            rightNum: hasRight ? pairNew++ : null,
            rightText: hasRight ? addedLines[k] : null,
            rightType: hasRight ? 'added' : 'empty',
          });
        }
        i += 1;
        continue;
      }

      for (const text of lines) {
        splitRows.push({
          leftNum: oldLine,
          leftText: text,
          leftType: 'removed',
          rightNum: null,
          rightText: null,
          rightType: 'empty',
        });
        unifiedRows.push({ oldNum: oldLine, newNum: null, type: 'removed', text });
        oldLine += 1;
        removedCount += 1;
      }
      continue;
    }

    if (part.added) {
      for (const text of lines) {
        splitRows.push({
          leftNum: null,
          leftText: null,
          leftType: 'empty',
          rightNum: newLine,
          rightText: text,
          rightType: 'added',
        });
        unifiedRows.push({ oldNum: null, newNum: newLine, type: 'added', text });
        newLine += 1;
        addedCount += 1;
      }
      continue;
    }

    for (const text of lines) {
      splitRows.push({
        leftNum: oldLine,
        leftText: text,
        leftType: 'context',
        rightNum: newLine,
        rightText: text,
        rightType: 'context',
      });
      unifiedRows.push({ oldNum: oldLine, newNum: newLine, type: 'context', text });
      oldLine += 1;
      newLine += 1;
    }
  }

  return { splitRows, unifiedRows, addedCount, removedCount };
}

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
  const { splitRows, unifiedRows, addedCount, removedCount } = useMemo(
    () => buildDiffModel(original, proposed),
    [original, proposed],
  );

  if (splitRows.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-[var(--lg-text-3)]">
        暂无内容差异
      </div>
    );
  }

  if (effectiveMode === 'unified') {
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
