// @vitest-environment happy-dom
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionGlobalConfig } from 'motion/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Playground } from '@/components/playground';
import { setPlaygroundKey } from '@/lib/client/key-store';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

MotionGlobalConfig.skipAnimations = true;

const KEY = 'sk_doc_abcd0123456789-secret-tail';

afterEach(() => {
  setPlaygroundKey('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('playground connect command', () => {
  it('masks the key on screen and copies it in full', async () => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    setPlaygroundKey(KEY);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    root.render(createElement(Playground));
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
    const copyButton = (step: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="复制：${step}"]`)!;

    for (const [tab, step] of [
      ['Claude Code', '或不装插件'],
      ['Cursor', '写入 .cursor/mcp.json'],
    ]) {
      await vi.waitFor(() => expect(button(tab)).toBeTruthy());
      button(tab).click();
      await vi.waitFor(() => expect(container.textContent).toContain('Bearer sk_doc_abcd••••'));
      await vi.waitFor(() => expect(container.textContent).toContain(tab === 'Cursor' ? 'mcpServers' : 'claude mcp add'));
      expect(container.textContent).not.toContain('secret-tail');
      await vi.waitFor(() => expect(copyButton(step)).toBeTruthy(), { timeout: 3000 });
      copyButton(step).click();
      await vi.waitFor(() => expect(copy.mock.lastCall?.[0]).toContain(`Bearer ${KEY}`));
    }
    root.unmount();
    container.remove();
  });
});
