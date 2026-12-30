import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const budgets = vi.hoisted(() => ({ read: 12_000, openApiDelay: 0 }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/docs/openapi', async (original) => {
  const actual = await original<typeof import('@/lib/docs/openapi')>();
  return {
    ...actual,
    validateOpenApiBlockInDocument: (...args: Parameters<typeof actual.validateOpenApiBlockInDocument>) => {
      for (const until = performance.now() + budgets.openApiDelay; performance.now() < until; );
      return actual.validateOpenApiBlockInDocument(...args);
    },
  };
});
vi.mock('@/lib/docs/parse-budget', async (original) => ({
  ...(await original<typeof import('@/lib/docs/parse-budget')>()),
  get READ_PARSE_BUDGET_MS() {
    return budgets.read;
  },
}));

import { ParseBudgetError, withParseBudget } from '@/lib/docs/parse-budget';
import { renderMarkdown } from '@/lib/docs/render';
import { searchStructure } from '@/lib/docs/search-structure';
import { listSections } from '@/lib/docs/sections';
import {
  MAX_FRONTMATTER_BYTES,
  MAX_HEADING_LENGTH,
  MAX_MATH_LENGTH,
  MAX_REFERENCED_CHARS,
  MAX_TABLE_CELLS,
  firstSubheading,
  readFrontmatter,
  splitFrontmatter,
  validateDocument,
} from '@/lib/docs/validate';

const page = (body: string) => `---\ntitle: 页面\n---\n\n${body}\n`;

/** As many whole parts as fit under the document size limit. */
function fill(part: (index: number) => string, max = 255 * 1024): string {
  let out = '';
  for (let index = 0, size = 0; ; index += 1) {
    const next = part(index);
    size += Buffer.byteLength(next);
    if (size > max) return out;
    out += next;
  }
}

const largeDocuments: Record<string, string> = {
  'one table': `| 字段 | 类型 | 说明 |\n| --- | --- | --- |\n${fill((i) => `| user_field_${i} | **string** | 见 [说明](/docs/a_b#x_y) |\n`, 250 * 1024)}`,
  'a change log': fill((i) => `- 修复 \`get_user_by_id\`，见 [issue ${i}](https://example.com/a/b/issues/${i})\n`),
  prose: fill(
    (i) =>
      `## 第 ${i} 节\n\n说明文字，包含 **重点**、*强调*、\`inline_code\`、[链接](https://example.com/a_${i}) 和 https://example.com/p_${i} 。\n\n`,
  ),
};

const seconds = (run: () => unknown) => {
  const started = performance.now();
  run();
  return (performance.now() - started) / 1000;
};

describe('large legitimate documents', () => {
  it.each(Object.entries(largeDocuments))('accepts and shows %s', { timeout: 60_000 }, async (_name, body) => {
    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    await expect(renderMarkdown(body, 'mdx')).resolves.toBeDefined();
    expect(listSections(body, 'mdx')).toBeDefined();
    expect(searchStructure(body).contents.length).toBeGreaterThan(0);
  });

  it('accepts every page shipped with the repository', { timeout: 60_000 }, () => {
    const root = path.resolve(import.meta.dirname, '../content/docs');
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => /\.mdx?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(path.join(root, file), 'utf8');
      expect(() => validateDocument(source, file.endsWith('.md') ? 'md' : 'mdx'), file).not.toThrow();
    }
  });
});

describe('the parse budget', () => {
  const busy = () => {
    for (;;);
  };

  it('stops work that runs past it and reports a content error', () => {
    expect(() => withParseBudget(50, busy)).toThrow(ParseBudgetError);
    expect(() => withParseBudget(50, busy)).toThrow(expect.objectContaining({ code: 'invalid_content' }));
  });

  it('passes results and errors through, also when nested', () => {
    expect(withParseBudget(1000, () => withParseBudget(1, () => 'done'))).toBe('done');
    expect(() =>
      withParseBudget(1000, () => {
        throw new TypeError('inner');
      }),
    ).toThrow(TypeError);
    expect(() => withParseBudget(50, busy)).toThrow(ParseBudgetError);
  });

  it('applies to writes, section reads, page rendering and search indexing', async () => {
    const body = largeDocuments.prose;
    expect(() => validateDocument(page(body), 'mdx', 1)).toThrow(ParseBudgetError);
    budgets.read = 1;
    try {
      expect(() => listSections(body, 'mdx')).toThrow(ParseBudgetError);
      await expect(renderMarkdown(body, 'mdx')).rejects.toThrow(ParseBudgetError);
      expect(searchStructure(body)).toEqual({ headings: [], contents: [] });
    } finally {
      budgets.read = 12_000;
    }
  });

  it('fails the same read at once after it has run out of time', () => {
    expect(() => withParseBudget(50, busy, 'same work')).toThrow(ParseBudgetError);
    const run = vi.fn();
    expect(() => withParseBudget(1000, run, 'same work')).toThrow(ParseBudgetError);
    expect(run).not.toHaveBeenCalled();
    expect(withParseBudget(1000, () => 'other', 'other work')).toBe('other');
  });

  it('times the Markdown parser only, not the checks of an API description', () => {
    const block = '```openapi\nopenapi: 3.1.0\ninfo:\n  title: a\npaths: {}\n```';
    budgets.openApiDelay = 400;
    try {
      expect(() => validateDocument(page(block), 'mdx', 300)).not.toThrow();
    } finally {
      budgets.openApiDelay = 0;
    }
  });
});

describe('checks that read the source directly stay linear', () => {
  it('handles long runs in comments, container markers and headings', () => {
    expect(seconds(() => validateDocument(page('<!-- a -->'.repeat(20_000)), 'md'))).toBeLessThan(5);
    expect(seconds(() => validateDocument(page(`${'> '.repeat(30)}x`), 'md'))).toBeLessThan(2);
    expect(seconds(() => firstSubheading(`## a${' '.repeat(200_000)}b`))).toBeLessThan(1);
  });

  it('keeps comments, subheadings and custom ids reading as before', () => {
    for (const body of ['<!-- a --> <!-- b -->', '<!-- b\n\nc -->']) {
      expect(() => validateDocument(page(body), 'md')).not.toThrow();
    }
    for (const body of ['<!--> x -->', '<!-- a --!> <b> -->', '<!-- a --> <b>x</b>', '<!-- a']) {
      expect(() => validateDocument(page(body), 'md'), body).toThrow();
    }
    expect(firstSubheading('# t\n\n##  二级 标题  \n')).toBe('二级 标题');
    expect(firstSubheading('## \n正文')).toBeUndefined();
    expect(listSections('## 名称 [#custom]  \n\n## [#a] 前缀\n\n## 尾 [#]', 'md').map(({ id, title }) => [id, title])).toEqual(
      [
        ['custom', '名称'],
        ['a-前缀', '[#a] 前缀'],
        ['尾-', '尾 [#]'],
      ],
    );
  });

  it('limits table cells and heading length, on writes and on rendering', async () => {
    const columns = 500;
    const rows = Math.ceil(MAX_TABLE_CELLS / columns);
    const wide = `${'|a'.repeat(columns)}|\n${'|-'.repeat(columns)}|\n${'|b|\n'.repeat(rows)}`;
    expect(() => validateDocument(page(wide), 'md')).toThrow(/table/i);
    await expect(renderMarkdown(wide, 'md')).rejects.toThrow(/table/i);
    for (const heading of [`## 甲${' '.repeat(MAX_HEADING_LENGTH)}乙`, `${'长段落'.repeat(MAX_HEADING_LENGTH / 2)}\n---`]) {
      expect(() => validateDocument(page(heading), 'md')).toThrow(/heading exceeds/);
      await expect(renderMarkdown(heading, 'md')).rejects.toThrow(/heading exceeds/);
    }
    expect(() => validateDocument(page(`## ${'长'.repeat(MAX_HEADING_LENGTH)}`), 'md')).not.toThrow();
  });

  it('limits frontmatter and single math expressions', async () => {
    const address = `/${'a'.repeat(4096)}`;
    const referenced = `[r]: ${address}\n\n${'[r] '.repeat(Math.ceil(MAX_REFERENCED_CHARS / 4096) + 1)}`;
    expect(() => validateDocument(page(referenced), 'md')).toThrow(/Reference links expand/);
    await expect(renderMarkdown(referenced, 'md')).rejects.toThrow(/Reference links expand/);
    expect(() => readFrontmatter(`title: ${'a'.repeat(MAX_FRONTMATTER_BYTES)}`)).toThrow(/Frontmatter exceeds/);
    const long = `$$\n${'a+'.repeat(MAX_MATH_LENGTH / 2)}b\n$$`;
    expect(() => validateDocument(page(long), 'md')).toThrow(/math expression exceeds/);
    await expect(renderMarkdown(splitFrontmatter(page(long)).body, 'md')).resolves.toBeDefined();
  });
});
