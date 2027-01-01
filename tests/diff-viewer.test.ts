import { describe, expect, it } from 'vitest';
import { buildDiffModel } from '@/components/diff-viewer';

const numbered = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `line ${from + index}`);
const text = (lines: string[]) => `${lines.join('\n')}\n`;

describe('the diff model', () => {
  it('folds unchanged runs away from a change and keeps three lines of context', () => {
    const before = numbered(40);
    const after = [...before];
    after[19] = 'line 20 changed';
    const model = buildDiffModel(text(before), text(after));

    expect(model).toMatchObject({ addedCount: 1, removedCount: 1 });
    const [head, ...rest] = model.unifiedItems;
    expect(head).toMatchObject({ kind: 'fold', oldStart: 1, newStart: 1 });
    expect((head as { lines: string[] }).lines).toEqual(numbered(16));
    const tail = rest.at(-1) as { kind: string; oldStart: number; lines: string[] };
    expect(tail).toMatchObject({ kind: 'fold', oldStart: 24 });
    expect(tail.lines).toEqual(numbered(17, 24));
    expect(rest.slice(0, -1).map((row) => ('type' in row ? row.type : 'fold'))).toEqual([
      'context', 'context', 'context', 'removed', 'added', 'context', 'context', 'context',
    ]);
  });

  it('pairs a replaced line in the split view and numbers both sides', () => {
    const model = buildDiffModel('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(model.splitItems).toEqual([
      { leftNum: 1, leftText: 'a', leftType: 'context', rightNum: 1, rightText: 'a', rightType: 'context' },
      { leftNum: 2, leftText: 'b', leftType: 'removed', rightNum: 2, rightText: 'B', rightType: 'added' },
      { leftNum: 3, leftText: 'c', leftType: 'context', rightNum: 3, rightText: 'c', rightType: 'context' },
      { leftNum: null, leftText: null, leftType: 'empty', rightNum: 4, rightText: 'd', rightType: 'added' },
    ]);
  });

  it('shows short unchanged runs instead of folding them, and nothing for equal texts', () => {
    const before = numbered(8);
    const model = buildDiffModel(text(before), text([...before, 'line 9']));
    expect(model.unifiedItems[0]).toMatchObject({ kind: 'fold', oldStart: 1 });
    expect(model.unifiedItems.filter((item) => 'type' in item)).toHaveLength(4);

    const short = buildDiffModel('a\nb\nc\nd\n', 'x\nb\nc\nd\ne\n');
    expect(short.unifiedItems.every((item) => 'type' in item)).toBe(true);

    expect(buildDiffModel('same\r\n', 'same\n').splitItems).toEqual([]);
  });
});
