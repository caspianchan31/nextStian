import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePrincipal } from '@/lib/auth/principal';
import { consumeRateLimitBucket, resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { renderDraftPreview, type DraftPreviewResult } from '@/lib/docs/preview-action';
import { renderMarkdown } from '@/lib/docs/render';
import { createDoc } from '@/lib/docs/service';
import { getSource } from '@/lib/docs/source';
import { MAX_DOC_BYTES, MAX_TABLE_CELLS } from '@/lib/docs/validate';
import { createSpace } from '@/lib/spaces/service';

const request = vi.hoisted(() => ({ headers: new Headers({ host: 'localhost:3000' }) }));

vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({ headers: async () => request.headers }));
vi.mock('@/lib/auth/principal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/principal')>()),
  resolvePrincipal: vi.fn(),
}));

const user = (id: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('pv-owner', 'owner');
const editor = user('pv-editor');
const viewer = user('pv-viewer');
const outsider = user('pv-outsider');

const SAMPLE = `---
title: 预览一致
description: 同一份内容
---

## 表格

| 名称 | 状态 |
| :--- | ---: |
| **甲** | ~~旧~~ 新 |

- [x] 已完成
- [ ] 未完成
  1. 嵌套

#### 四级标题

行内公式 $E = mc^2$。

$$
\\frac{1}{n}
$$

\`\`\`ts
const answer: number = 42;
\`\`\`

\`\`\`mermaid
graph TD; A-->B
\`\`\`

\`\`\`openapi
openapi: 3.1.0
info:
  title: Demo
  version: 1.0.0
paths:
  /ping:
    get:
      summary: Ping
      responses:
        '200':
          description: ok
\`\`\`

<Callout type="warn" title="注意">
  提示里的 **粗体**
</Callout>

<Cards>
  <Card title="入口" href="/docs/main" description="说明" />
</Cards>

<Steps>
  <Step>
    ### 第一步
  </Step>
</Steps>

<Tabs items="甲,乙">
  <Tab value="甲">甲的内容</Tab>
  <Tab value="乙">乙的内容</Tab>
</Tabs>

<Accordions>
  <Accordion title="问题">回答</Accordion>
</Accordions>
`;

const preview = (as: Principal, input: Partial<Record<'space' | 'format' | 'content', unknown>> = {}) => {
  vi.mocked(resolvePrincipal).mockResolvedValue(as);
  return renderDraftPreview({ space: 'main', format: 'mdx', content: SAMPLE, ...input });
};

const html = (node: ReactNode) => renderToStaticMarkup(createElement(Fragment, null, node));

function markup(result: DraftPreviewResult): string {
  if (!result.ok) throw new Error(result.error);
  return html(result.body);
}

beforeAll(async () => {
  vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    [owner, editor, viewer, outsider].map((item) => ({
      id: item.userId,
      name: item.name,
      email: item.email,
      emailVerified: true,
      role: item.role,
    })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
  await createSpace(owner, { slug: 'team', name: '团队', visibility: 'private' });
});

beforeEach(() => {
  resetRateLimitsForTests();
  request.headers = new Headers({ host: 'localhost:3000' });
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

describe('editor preview', () => {
  it('renders a draft with the same markup as the published page', async () => {
    await createDoc(owner, { space: 'main', path: 'parity.mdx', content: SAMPLE });
    const page = (await getSource(owner, 'main')).getPage(['parity']);
    expect(page).toBeDefined();
    const published = html((await renderMarkdown(page!.data.body, page!.data.format)).body);
    const drafted = markup(await preview(editor));

    expect(drafted).toBe(published);
    for (const part of ['<table', 'type="checkbox"', '<del>', '<h4', 'katex', 'nextstian-math-block', 'shiki']) {
      expect(drafted).toContain(part);
    }
    expect(drafted).toContain('role="tablist"');
    expect(drafted).toContain('fd-steps');
    expect(drafted).toContain('data-mermaid-block="true"');
    expect(drafted).toContain('data-openapi-operation="true"');
    for (const source of ['<Steps>', '<Tabs', '<Callout', '<Accordion', '```', '$$']) {
      expect(drafted).not.toContain(source.replace('<', '&lt;'));
    }
  });

  it('renders .md drafts as Markdown, like the published page', async () => {
    const content = '# 标题\n\n<Steps>原文</Steps>\n';
    const drafted = markup(await preview(editor, { format: 'md', content }));
    expect(drafted).toBe(html((await renderMarkdown(content, 'md')).body));
  });

  it('only lets people who can edit the space preview', async () => {
    const denied = { ok: false, error: '没有权限预览这个空间' };
    expect(await preview(ANONYMOUS_PRINCIPAL)).toEqual(denied);
    expect(await preview(viewer)).toEqual(denied);
    expect(await preview(outsider, { space: 'team' })).toEqual(denied);
    expect(await preview(editor, { space: 'team' })).toEqual(denied);
    expect(await preview(editor, { space: 'missing' })).toEqual(denied);
    expect((await preview(owner, { space: 'team', content: '正文' })).ok).toBe(true);

    request.headers = new Headers({ host: 'localhost:3000', origin: 'https://evil.example' });
    expect(await preview(editor)).toEqual(denied);
    request.headers = new Headers({ host: 'evil.example' });
    expect(await preview(editor)).toEqual(denied);
  });

  it('rejects malformed and oversized input before rendering', async () => {
    for (const input of [
      { space: 1 },
      { space: '' },
      { space: 'a'.repeat(129) },
      { format: 'html' },
      { content: { toString: () => 'x' } },
      { content: undefined },
    ]) {
      expect(await preview(editor, input)).toEqual({ ok: false, error: '预览请求无效' });
    }
    const result = await preview(editor, { content: 'a'.repeat(MAX_DOC_BYTES + 1) });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('KiB') });
  });

  it('keeps the published render limits', async () => {
    const columns = 500;
    const rows = Math.ceil(MAX_TABLE_CELLS / columns);
    const wide = `${'|a'.repeat(columns)}|\n${'|-'.repeat(columns)}|\n${'|b|\n'.repeat(rows)}`;
    expect(await preview(editor, { format: 'md', content: wide })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/无法解析.*table/i),
    });

    const unsafe = markup(await preview(editor, { content: '[x](javascript:alert(1))\n\n<Card href="javascript:x" title="t" />' }));
    expect(unsafe).not.toContain('javascript:');
  });

  it('caps how often one person can ask for a preview', async () => {
    for (let index = 0; index < 120; index += 1) consumeRateLimitBucket(`editor_preview:${editor.userId}`, 120, 60);
    expect(await preview(editor, { content: '正文' })).toMatchObject({ ok: false, retryAfter: expect.any(Number) });
    expect((await preview(owner, { content: '正文' })).ok).toBe(true);
  });
});
