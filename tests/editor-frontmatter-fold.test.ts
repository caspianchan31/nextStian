// @vitest-environment happy-dom
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor, updateEditorFrontmatter } from '@/components/editor';
import { foldableFrontmatter, hiddenLineCount } from '@/lib/editor/frontmatter-fold';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  usePathname: () => '/edit/main',
}));

describe('which frontmatter the source box may fold', () => {
  it.each([
    ['---\ntitle: A\n---\nbody', '---\ntitle: A\n---\n'],
    ['---\r\ntitle: "A"\r\n# note\r\ntags: [x, y]\r\n---\r\n\r\nbody\r\n', '---\r\ntitle: "A"\r\n# note\r\ntags: [x, y]\r\n---\r\n'],
    ["---\ntitle: 'It''s'\ndescription: >\n  folded\n  text\nextra: 1\n---\n", "---\ntitle: 'It''s'\ndescription: >\n  folded\n  text\nextra: 1\n---\n"],
    ['---\n# only a comment\n---\nbody', '---\n# only a comment\n---\n'],
  ])('folds exactly the header of %j', (source, header) => {
    expect(foldableFrontmatter(source)).toBe(header);
    expect(source.startsWith(header)).toBe(true);
  });

  it.each([
    ['no header', 'body only\n'],
    ['an empty page', ''],
    ['an unterminated header', '---\ntitle: A\nbody\n'],
    ['a header closing at the end of the file', '---\ntitle: A\n---'],
    ['an unclosed quote', '---\ntitle: "A\n---\nbody'],
    ['a repeated key', '---\ntitle: A\ntitle: B\n---\nbody'],
    ['a list instead of fields', '---\n- a\n- b\n---\nbody'],
    ['plain text instead of fields', '---\njust words\n---\nbody'],
    ['a header that does not start the file', '\n---\ntitle: A\n---\nbody'],
  ])('keeps %s in sight', (_, source) => {
    expect(foldableFrontmatter(source)).toBeNull();
  });

  it('counts the lines it hides', () => {
    expect(hiddenLineCount('')).toBe(0);
    expect(hiddenLineCount('---\ntitle: A\n---\n')).toBe(3);
    expect(hiddenLineCount('---\r\ntitle: A\r\n---\r\n')).toBe(3);
  });

  /* Unfolded, the box shows the header rewritten with the title typed above; saving rewrites it once more. */
  it.each([
    '---\r\ntitle: A\r\n# c\r\n---\r\n\r\nbody\r\n',
    '---\ntitle: A\ndescription: >\n  long\n  text\nextra: 1\n---\nbody',
    'no header\n',
    '---\ntitle: "broken\nbody',
    '',
  ])('rewrites %j the same way twice', (source) => {
    const once = updateEditorFrontmatter(source, ' 新 ', '描述');
    expect(updateEditorFrontmatter(once, ' 新 ', '描述')).toBe(once);
    const cleared = updateEditorFrontmatter(source, '新', '');
    expect(updateEditorFrontmatter(cleared, '新', '')).toBe(cleared);
  });
});

const HEADER = '---\r\n# 注释保留\r\ntitle: \'页面\'\r\ndescription: "旧描述"\r\ntags: [a, b]\r\n---\r\n';
const BODY = '\r\n正文第一行\r\n';

let content = `${HEADER}${BODY}`;
let writes: Array<{ content: string }> = [];
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  content = `${HEADER}${BODY}`;
  writes = [];
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return answer({ version: 3 });
    }
    if (url.pathname === '/api/admin/spaces/main') return answer({ space: { slug: 'main', blockEditor: false } });
    if (url.pathname === '/api/admin/doc/permissions') return answer({ effective: { viewer: { level: 'manager' } } });
    if (url.pathname === '/api/admin/revisions') return answer({ revisions: [] });
    if (url.pathname === '/api/stats') return answer({ docs: [] });
    if (url.searchParams.has('path')) {
      return answer({ path: 'page.mdx', docId: 'doc-1', title: '页面', description: '旧描述', version: 2, content });
    }
    return answer({ docs: [{ path: 'page.mdx', url: '/docs/main', title: '页面', version: 2 }], deleted: [] });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const render = () =>
  root.render(
    createElement(Editor, {
      initialUrl: '/docs/main',
      canRollback: true,
      renderPreview: async () => ({ ok: false as const, error: '无预览' }),
    }),
  );

async function until<T>(read: () => T): Promise<NonNullable<T>> {
  return vi.waitFor(
    () => {
      const value = read();
      if (!value) throw new Error(`not there yet: ${container.textContent?.slice(0, 200)}`);
      return value;
    },
    { timeout: 10_000, interval: 20 },
  );
}

const area = () => container.querySelector<HTMLTextAreaElement>('textarea#doc-source');
const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-controls="doc-source"]');
const state = () => container.querySelector('[aria-label="保存状态"]')?.getAttribute('data-state');

function fill(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

async function open() {
  render();
  await until(area);
  await until(() => state() === 'saved');
  return area()!;
}

describe('the folded frontmatter in the source box', () => {
  it('starts folded and saves every byte of the header unchanged', async () => {
    const source = await open();
    expect(source.value).toBe(BODY);
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle()?.textContent).toContain('展开页头');

    fill(source, `${BODY}新的一段\r\n`);
    await until(() => writes.length === 1);
    expect(writes[0].content).toBe(`${HEADER}${BODY}新的一段\r\n`);
  });

  it('unfolds to the same text and folds again without writing anything', async () => {
    const source = await open();
    toggle()!.click();
    await until(() => area()?.value === content);
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    toggle()!.click();
    await until(() => area()?.value === BODY);
    expect(source.isConnected).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(state()).toBe('saved');
    expect(writes).toEqual([]);
  });

  it('applies a title typed into the unfolded header, as before', async () => {
    await open();
    toggle()!.click();
    await until(() => area()?.value === content);
    const edited = content.replace("title: '页面'", "title: '新标题'");
    fill(area()!, edited);
    const title = container.querySelector<HTMLInputElement>('[aria-label="页面标题"]')!;
    await until(() => title.value === '新标题');
    await until(() => writes.length === 1);
    expect(writes[0].content).toBe(updateEditorFrontmatter(edited, '新标题', '旧描述'));
    expect(writes[0].content).toContain('# 注释保留');
    expect(writes[0].content).toContain('tags: [a, b]');
  });

  it('shows the title typed above in the unfolded header right away', async () => {
    await open();
    const title = container.querySelector<HTMLInputElement>('[aria-label="页面标题"]')!;
    fill(title, '上方改的标题');
    toggle()!.click();
    await until(() => area()?.value.includes('title: "上方改的标题"'));
    expect(area()!.value).toContain('# 注释保留');
    expect(area()!.value).toContain('tags: [a, b]');
    expect(area()!.value).toContain('正文第一行');
  });

  it('keeps a broken header in sight and offers no folding', async () => {
    content = '---\ntitle: "没闭合\n---\n正文\n';
    const source = await open();
    expect(source.value).toBe(content);
    expect(toggle()).toBeNull();
  });

  it('shows a page without a header as it is', async () => {
    content = '只有正文\n';
    const source = await open();
    expect(source.value).toBe(content);
    expect(toggle()).toBeNull();
  });
});
