import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorState } from '@tiptap/pm/state';
import { describe, expect, it, vi } from 'vitest';
import { insertEditorMarkdown } from '@/components/editor';
import { buildAssetMarkdownRef, isVideoFile, validateClientAssetFile } from '@/lib/client/assets';
import { refuseImage } from '@/lib/client/image-upload';
import { extractPageLinks } from '@/lib/docs/link-index';
import { renderMarkdown } from '@/lib/docs/render';
import { isSafeMediaUrl, validateDocument } from '@/lib/docs/validate';
import { insertImageTransaction } from '@/lib/editor/commands';
import { openBlockDocument, removedOpaque, serializeBlockDocument, verifyBlockDocument } from '@/lib/editor/document';
import { insertImageAt } from '@/lib/editor/upload';
import { videoTagAttributes } from '@/lib/editor/video';

vi.mock('server-only', () => ({}));

const page = (body: string) => `---\ntitle: T\n---\n\n${body}\n`;
const VIDEO = '<Video src="/api/spaces/main/assets/ast_0123456789abcdef" title="demo.mp4" />';
const html = (node: ReactNode) => renderToStaticMarkup(createElement(Fragment, null, node));

function open(source: string) {
  const result = openBlockDocument(source, 'mdx');
  if (!result.ok) throw new Error(result.reason);
  return { document: result.document, doc: result.document.schema.nodeFromJSON(result.document.content) };
}

describe('<Video> in MDX', () => {
  it('is accepted with a relative or https src', () => {
    expect(() => validateDocument(page(VIDEO), 'mdx')).not.toThrow();
    expect(() => validateDocument(page('<Video src="https://cdn.example.com/a.webm" />'), 'mdx')).not.toThrow();
    expect(() => validateDocument(page(`Text ${VIDEO} inline`), 'mdx')).not.toThrow();
  });

  it.each([
    '<Video src="javascript:alert(1)" />',
    '<Video src="mailto:a@example.com" />',
    '<Video src="//evil.example/a.mp4" />',
    '<Video src="data:video/mp4;base64,AAAA" />',
    '<Video title="no source" />',
    '<Video src={url} />',
    '<Video src="/a.mp4" autoplay="true" />',
    '<Video src="/a.mp4" onError="alert(1)" />',
  ])('rejects %j', (body) => {
    expect(() => validateDocument(page(body), 'mdx')).toThrow();
  });

  it('accepts only relative, http and https media addresses', () => {
    expect(isSafeMediaUrl('/api/spaces/main/assets/ast_1')).toBe(true);
    expect(isSafeMediaUrl('https://example.com/a.mp4')).toBe(true);
    expect(isSafeMediaUrl('MAILTO:x@y')).toBe(false);
    expect(isSafeMediaUrl(' ')).toBe(false);
  });

  it('renders a native player with controls that only loads metadata', async () => {
    const out = html((await renderMarkdown(page(VIDEO), 'mdx')).body);
    expect(out).toMatch(/<video[^>]*src="\/api\/spaces\/main\/assets\/ast_0123456789abcdef"/);
    expect(out).toContain('controls=""');
    expect(out).toContain('preload="metadata"');
    expect(out).toContain('playsInline=""');
    expect(out).toContain('title="demo.mp4"');
  });

  it('drops an unsafe src on disk instead of rendering it', async () => {
    const out = html((await renderMarkdown(page('<Video src="javascript:alert(1)" title="x" />'), 'mdx')).body);
    expect(out).not.toContain('<video');
    expect(out).not.toContain('javascript:');
  });

  it('is not rendered on .md pages, which ignore raw HTML', async () => {
    const out = html((await renderMarkdown(page(VIDEO), 'md')).body);
    expect(out).not.toContain('<video');
  });

  it('counts as an attachment link for backlinks and broken link checks', () => {
    const { links } = extractPageLinks(page(VIDEO), 'guide.mdx', 'main');
    expect(links).toEqual([
      expect.objectContaining({
        kind: 'asset',
        assetSpace: 'main',
        assetId: 'ast_0123456789abcdef',
        label: 'demo.mp4',
        href: '/api/spaces/main/assets/ast_0123456789abcdef',
      }),
    ]);
  });
});

describe('<Video> in the block editor', () => {
  it('opens as a read-only video block and saves byte for byte', () => {
    const source = page(`Intro\n\n${VIDEO}\n\nOutro`);
    const { document, doc } = open(source);
    expect(document.opaque).toEqual(['视频']);
    expect(doc.child(1).type.name).toBe('opaqueBlock');
    expect(serializeBlockDocument(document, doc)).toBe(source);
    expect(removedOpaque(document, doc)).toEqual([]);
  });

  it('keeps the video when the text around it is edited', () => {
    const source = page(`Intro\n\n${VIDEO}\n\nOutro`);
    const { document, doc } = open(source);
    const edited = EditorState.create({ doc }).tr.insertText(' more', doc.child(0).nodeSize - 1).doc;
    const result = verifyBlockDocument(document, edited);
    expect(result).toEqual({ ok: true, source: page(`Intro more\n\n${VIDEO}\n\nOutro`) });
  });

  it('inserts a video from the asset drawer as a block of its own', () => {
    const { document, doc } = open(page('Hello world'));
    const state = EditorState.create({ doc });
    const next = state.apply(insertImageTransaction(state, VIDEO)).doc;
    expect(next.childCount).toBe(2);
    expect(next.child(1).type.name).toBe('opaqueBlock');
    expect(verifyBlockDocument(document, next)).toEqual({ ok: true, source: page(`Hello world\n\n${VIDEO}`) });
  });

  it('puts an uploaded video after the paragraph it was pasted in', () => {
    const { document, doc } = open(page('Hello world\n\nNext'));
    const state = EditorState.create({ doc });
    const { tr } = insertImageAt(state, 6, VIDEO);
    expect(verifyBlockDocument(document, tr.doc)).toEqual({ ok: true, source: page(`Hello world\n\n${VIDEO}\n\nNext`) });
  });

  it('reads the preview attributes only from a lone, safe <Video> tag', () => {
    expect(videoTagAttributes(VIDEO)).toEqual({ src: '/api/spaces/main/assets/ast_0123456789abcdef', title: 'demo.mp4' });
    expect(videoTagAttributes('<Video src="javascript:alert(1)" />')).toBeNull();
    expect(videoTagAttributes('<Video src="/a.mp4" /> trailing')).toBeNull();
    expect(videoTagAttributes('<Callout src="/a.mp4" />')).toBeNull();
  });
});

describe('inserting a video into the source editor', () => {
  it('puts it on its own lines', () => {
    const source = '---\ntitle: a\n---\nHello world';
    const at = source.indexOf(' world');
    const { value, caret } = insertEditorMarkdown(source, VIDEO, at, at);
    expect(value).toBe(`---\ntitle: a\n---\nHello\n\n${VIDEO}\n\n world`);
    expect(value.slice(0, caret)).toBe(`---\ntitle: a\n---\nHello\n\n${VIDEO}\n\n`);
    expect(insertEditorMarkdown('Para\n\n', VIDEO, 6, 6).value).toBe(`Para\n\n${VIDEO}\n`);
  });
});

describe('client checks for video files', () => {
  const file = (name: string, type: string, size = 8) => new File([new Uint8Array(size)], name, { type });

  it('accepts MP4, WebM and MOV videos larger than the image limit', () => {
    const big = { size: 300 * 1024 * 1024 } as const;
    const mp4 = Object.defineProperty(file('clip.mp4', 'video/mp4'), 'size', { value: big.size });
    expect(isVideoFile(mp4)).toBe(true);
    expect(validateClientAssetFile(mp4)).toBeNull();
    expect(validateClientAssetFile(file('clip.webm', 'video/webm'))).toBeNull();
    expect(validateClientAssetFile(file('clip.mov', 'video/quicktime'))).toBeNull();
    expect(validateClientAssetFile(file('clip.mov', ''))).toBeNull();
  });

  it('refuses other video containers and keeps the image limit for images', () => {
    expect(validateClientAssetFile(file('clip.mkv', 'video/x-matroska'))).toMatch(/MP4/);
    const bigImage = Object.defineProperty(file('a.png', 'image/png'), 'size', { value: 11 * 1024 * 1024 });
    expect(validateClientAssetFile(bigImage)).toMatch(/10MB/);
  });

  it('refuses videos on .md pages', () => {
    expect(refuseImage(file('clip.mp4', 'video/mp4'), 'md')).toMatch(/\.mdx/);
    expect(refuseImage(file('clip.mp4', 'video/mp4'), 'mdx')).toBeNull();
    expect(refuseImage(file('a.pdf', 'application/pdf'))).toBe('只能直接上传图片或视频');
  });

  it('builds a <Video> reference when the server sent none', () => {
    expect(
      buildAssetMarkdownRef({ filename: 'a "b".mp4', url: '/api/spaces/main/assets/ast_1', markdownRef: '', mimeType: 'video/mp4' }),
    ).toBe('<Video src="/api/spaces/main/assets/ast_1" title="a b.mp4" />');
  });
});
