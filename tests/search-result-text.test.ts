import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { highlighted, plain, type SearchHit } from '@/components/use-search';

const MARK = '<mark class="rounded-[3px] bg-[var(--lg-amber-soft)] font-semibold text-inherit">';

const hit = (content: string, highlights: [number, number][]): SearchHit => ({
  id: 'h1',
  url: '/docs/team/api',
  type: 'text',
  content,
  text: plain(content),
  pageId: 'p1',
  version: 1,
  citationUrl: '/cite/p1/1',
  highlights,
});

const render = (value: SearchHit) => renderToStaticMarkup(createElement(Fragment, null, ...highlighted(value, 40)));
const words = (value: string) => plain(value).replace(/\s+/g, ' ');

describe('search result text', () => {
  it('keeps underscores inside identifiers', () => {
    expect(plain('调用 batch_write 和 MAX_RETRY_COUNT')).toBe('调用 batch_write 和 MAX_RETRY_COUNT');
    expect(plain('配置 v2_beta 与 中文_标识')).toBe('配置 v2_beta 与 中文_标识');
    expect(plain('a__b')).toBe('a__b');
    expect(plain('`batch_write`')).toBe('batch_write');
  });

  it('still removes emphasis and other markup', () => {
    expect(words('_强调_ 和 __加粗__')).toBe('强调 和 加粗');
    expect(words('**bold** `code` # 标题')).toBe('bold code 标题');
    expect(words('**_both_**')).toBe('both');
    expect(words('trailing_ _leading')).toBe('trailing leading');
  });

  it('keeps an underscore next to a highlighted part of an identifier', () => {
    expect(plain('<mark>batch</mark>_write')).toBe('batch_write');
    expect(render(hit('调用 batch_write', [[3, 8]]))).toBe(`调用 ${MARK}batch</mark>_write`);
  });

  it('keeps highlight offsets aligned when emphasis is removed', () => {
    expect(render(hit('_注意_ batch_write', [[5, 16]]))).toBe(` 注意  ${MARK}batch_write</mark>`);
  });
});
