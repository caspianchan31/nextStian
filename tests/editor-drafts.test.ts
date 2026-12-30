import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearEditorDrafts,
  editorDraftKey,
  readEditorDraft,
  removeEditorDraft,
  writeEditorDraft,
} from '@/lib/client/editor-drafts';
import { leavesPage } from '@/lib/client/unsaved-guard';
import { insertEditorMarkdown } from '@/components/editor';
import { interleaveByPage } from '@/lib/docs/source';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('editor drafts', () => {
  const draft = { baseVersion: 3, content: '# 草稿', title: '标题', description: '' };

  it('keeps, reads and removes a draft keyed by document id', () => {
    vi.stubGlobal('sessionStorage', memoryStorage());
    const key = editorDraftKey('main', { docId: 'doc_1', path: 'a.mdx' });
    expect(key).toBe(editorDraftKey('main', { docId: 'doc_1', path: 'renamed.mdx' }));
    expect(writeEditorDraft(key, draft)).toBe(true);
    expect(readEditorDraft(key)).toEqual(draft);
    removeEditorDraft(key);
    expect(readEditorDraft(key)).toBeNull();
  });

  it('clears only its own entries on sign-out', () => {
    const store = memoryStorage();
    vi.stubGlobal('sessionStorage', store);
    store.setItem('other', '1');
    writeEditorDraft(editorDraftKey('main', { path: 'a.mdx' }), draft);
    writeEditorDraft(editorDraftKey('main', { path: 'b.mdx' }), draft);
    clearEditorDrafts();
    expect(store.length).toBe(1);
  });

  it('ignores malformed values and missing storage', () => {
    const store = memoryStorage();
    vi.stubGlobal('sessionStorage', store);
    store.setItem('k', '{"content":1}');
    expect(readEditorDraft('k')).toBeNull();
    vi.stubGlobal('sessionStorage', undefined);
    expect(writeEditorDraft('k', draft)).toBe(false);
    expect(readEditorDraft('k')).toBeNull();
  });
});

describe('unsaved guard', () => {
  const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  const current = 'https://docs.test/edit/main/a';
  const link = (href: string, target = '', download = false) => ({ href, target, download });

  it('asks only when this tab would move to another page on the same site', () => {
    expect(leavesPage(click, link('/docs/main'), current)).toBe(true);
    expect(leavesPage(click, link('/edit/main/a?new=1'), current)).toBe(true);
    expect(leavesPage(click, link('#section'), current)).toBe(false);
    expect(leavesPage(click, link('/docs/main', '_blank'), current)).toBe(false);
    expect(leavesPage(click, link('/export.zip', '', true), current)).toBe(false);
    expect(leavesPage(click, link('https://other.test/'), current)).toBe(false);
    expect(leavesPage({ ...click, ctrlKey: true }, link('/docs/main'), current)).toBe(false);
  });
});

describe('attachment insertion', () => {
  const source = '---\ntitle: a\n---\nbody';

  it('never writes ahead of or inside the frontmatter', () => {
    expect(insertEditorMarkdown(source, '![x](y)', 0, 0).value).toBe(`${source}\n![x](y)\n`);
    expect(insertEditorMarkdown(source, '![x](y)', 5, 9).value).toBe(`${source}\n![x](y)\n`);
  });

  it('keeps inserting at the caret in the body', () => {
    const at = source.indexOf('body');
    expect(insertEditorMarkdown(source, '!', at, at)).toEqual({ value: '---\ntitle: a\n---\n!body', caret: at + 1 });
    expect(insertEditorMarkdown('plain', '!', 0, 0).value).toBe('!plain');
  });
});

describe('cross-space search merge', () => {
  it('alternates spaces page by page and keeps each page with its hits', () => {
    const hit = (id: string, type = 'page') => ({ id, type });
    const merged = interleaveByPage([[hit('a'), hit('a1', 'text'), hit('b')], [hit('c')]]);
    expect(merged.map((item) => item.id)).toEqual(['a', 'a1', 'c', 'b']);
    expect(interleaveByPage([])).toEqual([]);
  });
});
