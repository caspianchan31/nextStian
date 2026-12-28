import { describe, expect, it } from 'vitest';
import { expandCjkSearchQueries } from '@/lib/docs/source';

describe('CJK search query expansion', () => {
  it('keeps Latin queries unchanged', () => {
    expect(expandCjkSearchQueries('knowledge graph')).toEqual(['knowledge graph']);
  });

  it('adds overlapping Han bigrams while preserving the original query first', () => {
    expect(expandCjkSearchQueries('知识库页面')).toEqual([
      '知识库页面',
      '知识',
      '识库',
      '库页',
      '页面',
    ]);
  });

  it('supports mixed CJK scripts and removes duplicate bigrams', () => {
    expect(expandCjkSearchQueries('日本語ドキュメント')).toEqual([
      '日本語ドキュメント',
      '日本',
      '本語',
      '語ド',
      'ドキ',
      'キュ',
      'ュメ',
      'メン',
      'ント',
    ]);
  });
});
