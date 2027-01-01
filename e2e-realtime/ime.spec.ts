import type { Page } from '@playwright/test';
import { expect, openInRoom, prose, savedContent, seedPage, test } from './fixtures';

/*
 * Two people in one room while one of them spells words with an input method, driven through the
 * Chromium DevTools protocol. Each flow checks both screens and the saved page.
 */

const THREE_PARAGRAPHS = '甲段。\n\n乙段。\n\n丙段。';

/* The paragraphs a writer sees, without other people's carets. */
const shown = (page: Page) =>
  prose(page)
    .first()
    .evaluate((root) =>
      [...root.querySelectorAll('p')]
        .map((paragraph) => {
          const copy = paragraph.cloneNode(true) as HTMLElement;
          copy.querySelectorAll('.ns-caret, .ns-caret-label, br').forEach((node) => node.remove());
          return (copy.textContent ?? '').replace(/[\u2060\uFEFF\u200B]/g, '');
        })
        .filter(Boolean),
    );

const saved = async (page: Page, path: string) =>
  (await savedContent(page, path))
    .replace(/^---[\s\S]*?---\r?\n/, '')
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

async function expectEverywhere(page: Page, peer: Page, path: string, expected: string[]) {
  await expect.poll(() => shown(page), { timeout: 20_000 }).toEqual(expected);
  await expect.poll(() => shown(peer), { timeout: 20_000 }).toEqual(expected);
  await expect.poll(() => saved(page, path), { timeout: 25_000 }).toEqual(expected);
}

async function inputMethod(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await prose(page)
    .first()
    .evaluate((root) => {
      const counts = { start: 0, end: 0 };
      Object.assign(window, { __ime: counts });
      root.addEventListener('compositionstart', () => (counts.start += 1), true);
      root.addEventListener('compositionend', () => (counts.end += 1), true);
    });
  return {
    compose: (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    commit: (text: string) => cdp.send('Input.insertText', { text }),
    /* The browser went through real composition events, so the flow tested what it meant to. */
    expectComposed: async (times: number) => {
      const counts = await page.evaluate(() => (window as unknown as { __ime: { start: number; end: number } }).__ime);
      expect(counts.start).toBeGreaterThanOrEqual(times);
      expect(counts.end).toBeGreaterThanOrEqual(times);
    },
  };
}

async function caretAt(page: Page, text: string, key: 'Home' | 'End') {
  const paragraph = prose(page).first().locator('p').filter({ hasText: text }).first();
  await paragraph.click();
  /* Set through the page's selection: a Home key press does not always reach the start of the line. */
  await paragraph.evaluate((element, atStart) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement?.closest('.ns-caret') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const target = atStart ? texts[0] : texts[texts.length - 1];
    window.getSelection()?.collapse(target, atStart ? 0 : target.length);
  }, key === 'Home');
  await page.waitForTimeout(100);
}

type Ime = Awaited<ReturnType<typeof inputMethod>>;
interface Flow {
  name: string;
  run: (page: Page, peer: Page, ime: Ime, peerIme: Ime) => Promise<void>;
  expected: string[] | ((lines: string[]) => boolean);
}

const FLOWS: Flow[] = [
  {
    name: 'someone else types in another paragraph',
    run: async (page, peer, ime) => {
      await caretAt(page, '甲段。', 'End');
      await caretAt(peer, '乙段。', 'End');
      for (const [index, step] of ['n', 'ni', 'ni h', 'ni hao'].entries()) {
        await ime.compose(step);
        await peer.keyboard.insertText('子丑寅卯'[index]);
        await page.waitForTimeout(300);
      }
      await ime.commit('你好');
      await page.keyboard.insertText('！');
    },
    expected: ['甲段。你好！', '乙段。子丑寅卯', '丙段。'],
  },
  {
    name: 'someone else types earlier in the same paragraph',
    run: async (page, peer, ime) => {
      await caretAt(page, '甲段。', 'End');
      await caretAt(peer, '甲段。', 'Home');
      for (const [index, step] of ['s', 'sh', 'shi', 'shi jie'].entries()) {
        await ime.compose(step);
        await peer.keyboard.insertText('前缀内容'[index]);
        await page.waitForTimeout(300);
      }
      await ime.commit('世界');
      await page.keyboard.insertText('？');
    },
    expected: ['前缀内容甲段。世界？', '乙段。', '丙段。'],
  },
  {
    name: 'someone else types later in the same paragraph',
    run: async (page, peer, ime) => {
      await caretAt(page, '乙段。', 'Home');
      await caretAt(peer, '乙段。', 'End');
      for (const [index, step] of ['z', 'zh', 'zhon', 'zhong wen'].entries()) {
        await ime.compose(step);
        await peer.keyboard.insertText('后面追加'[index]);
        await page.waitForTimeout(300);
      }
      await ime.commit('中文');
      await page.keyboard.insertText('：');
    },
    expected: ['甲段。', '中文：乙段。后面追加', '丙段。'],
  },
  {
    name: 'both people spell words in different paragraphs',
    run: async (page, peer, ime, peerIme) => {
      await caretAt(page, '丙段。', 'End');
      await caretAt(peer, '甲段。', 'Home');
      for (const [mine, theirs] of [['s', 'y'], ['sh', 'yi'], ['shu', 'yi qi'], ['shu ru', 'yi qi da']]) {
        await ime.compose(mine);
        await peerIme.compose(theirs);
        await page.waitForTimeout(300);
      }
      await ime.commit('输入');
      await peerIme.commit('一起打');
      await page.keyboard.insertText('甲');
      await peer.keyboard.insertText('乙');
    },
    expected: ['一起打乙甲段。', '乙段。', '丙段。输入甲'],
  },
  {
    name: 'someone else adds a paragraph above',
    run: async (page, peer, ime) => {
      await caretAt(page, '丙段。', 'End');
      await caretAt(peer, '甲段。', 'End');
      await ime.compose('hu');
      await peer.keyboard.press('Enter');
      await peer.keyboard.insertText('新插的段');
      await page.waitForTimeout(1500);
      await ime.compose('hu an');
      await ime.commit('换行');
      await page.keyboard.insertText('。');
    },
    expected: ['甲段。', '新插的段', '乙段。', '丙段。换行。'],
  },
  {
    name: 'someone else types at the very place the word is being spelt',
    run: async (page, peer, ime) => {
      await caretAt(page, '乙段。', 'End');
      await caretAt(peer, '乙段。', 'End');
      await ime.compose('tong');
      await expect.poll(() => shown(peer)).toContain('乙段。tong');
      await peer.keyboard.insertText('同点');
      await page.waitForTimeout(1500);
      await ime.compose('tong shi');
      await ime.commit('同时');
    },
    /* Either writer's word may come first. */
    expected: (lines) =>
      lines.length === 3 && lines[0] === '甲段。' && /^乙段。(同点同时|同时同点)$/.test(lines[1]) && lines[2] === '丙段。',
  },
];

for (const flow of FLOWS) {
  for (const phone of [false, true]) {
    test(`while a word is spelt with an input method, ${flow.name}${phone ? ' @phone' : ''}`, async ({ page, peer, tag, theme, browserName }) => {
      test.skip(browserName !== 'chromium', 'Input method events are driven through the Chromium DevTools protocol');
      test.skip(theme !== 'light', 'Input method handling does not depend on the theme');
      const path = `rt-${tag}-ime-${FLOWS.indexOf(flow)}${phone ? '-phone' : ''}.mdx`;
      const url = await seedPage(page, { path, title: `RT IME ${tag}`, content: THREE_PARAGRAPHS });
      await openInRoom(page, url);
      await openInRoom(peer, url);
      const ime = await inputMethod(page);
      const peerIme = await inputMethod(peer);

      await flow.run(page, peer, ime, peerIme);

      if (Array.isArray(flow.expected)) {
        await expectEverywhere(page, peer, path, flow.expected);
      } else {
        const check = flow.expected;
        await expect.poll(async () => check(await shown(page)), { timeout: 20_000 }).toBe(true);
        await expectEverywhere(page, peer, path, await shown(page));
      }
      for (const view of [page, peer]) expect((await shown(view)).join('\n')).not.toMatch(/[a-z]/);
      await ime.expectComposed(1);
    });
  }
}
