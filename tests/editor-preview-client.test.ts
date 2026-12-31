// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorPreview, PREVIEW_DEBOUNCE_MS, type PreviewInput } from '@/components/editor-preview';
import type { DraftPreviewResult } from '@/lib/docs/preview-action';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLElement;
const pending: Array<{ input: PreviewInput; resolve: (result: DraftPreviewResult) => void }> = [];
const render = vi.fn(
  (input: PreviewInput) => new Promise<DraftPreviewResult>((resolve) => pending.push({ input, resolve })),
);

const show = (content: string) =>
  act(() => root.render(createElement(EditorPreview, { space: 'main', format: 'mdx', content, render })));
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const answer = (index: number, text: string) =>
  act(async () => pending[index].resolve({ ok: true, body: createElement('p', null, text) }));

beforeEach(() => {
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  pending.length = 0;
  render.mockClear();
  vi.useRealTimers();
});

describe('editor preview client', () => {
  it('waits for a pause in typing and sends only the latest text', async () => {
    await show('a');
    await wait(PREVIEW_DEBOUNCE_MS - 100);
    await show('ab');
    await wait(PREVIEW_DEBOUNCE_MS - 100);
    await show('abc');
    await wait(PREVIEW_DEBOUNCE_MS - 1);
    expect(render).not.toHaveBeenCalled();
    await wait(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(pending[0].input.content).toBe('abc');

    await answer(0, '结果 abc');
    expect(container.textContent).toContain('结果 abc');
  });

  it('keeps one request in flight and drops the answer for older text', async () => {
    await show('one');
    await wait(PREVIEW_DEBOUNCE_MS);
    await show('two');
    await wait(PREVIEW_DEBOUNCE_MS);
    await show('three');
    await wait(PREVIEW_DEBOUNCE_MS);
    expect(render).toHaveBeenCalledTimes(1);

    await answer(0, '旧结果');
    expect(container.textContent).not.toContain('旧结果');
    expect(render).toHaveBeenCalledTimes(2);
    expect(pending[1].input.content).toBe('three');

    await answer(1, '新结果');
    expect(container.textContent).toContain('新结果');
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good preview, shows the error and retries when told to wait', async () => {
    await show('ok');
    await wait(PREVIEW_DEBOUNCE_MS);
    await answer(0, '上一版');
    await show('busy');
    await wait(PREVIEW_DEBOUNCE_MS);
    await act(async () => pending[1].resolve({ ok: false, error: '预览太频繁', retryAfter: 2 }));
    expect(container.textContent).toContain('预览太频繁');
    expect(container.textContent).toContain('上一版');

    await wait(2000);
    expect(render).toHaveBeenCalledTimes(3);
    expect(pending[2].input.content).toBe('busy');
  });
});
