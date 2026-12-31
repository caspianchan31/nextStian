import type { Locator, Page } from '@playwright/test';
import { expect, expectToast, seedPage, test } from './fixtures';

/* A 1×1 PNG, so the server's file type check sees a real image. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Pastes an image file the way a screenshot comes from the clipboard: a file and no words. */
async function pasteImage(target: Locator, name: string) {
  await target.evaluate(
    (element, { data, filename }) => {
      const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], filename, { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    { data: PNG, filename: name },
  );
}

async function setBlockEditor(page: Page, on: boolean): Promise<boolean> {
  return page.evaluate(async (value) => {
    const read = await fetch('/api/admin/spaces/main', { cache: 'no-store' }).then((response) => response.json());
    const response = await fetch('/api/admin/spaces/main', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockEditor: value }),
    });
    if (!response.ok) throw new Error(await response.text());
    return read.space.blockEditor as boolean;
  }, on);
}

test('a pasted image uploads into the source and the block editor', async ({ page, tag }) => {
  const url = await seedPage(page, { path: `e2e-${tag}-paste.mdx`, title: `E2E Paste ${tag}`, content: 'Before the image.' });
  const blocksUrl = await seedPage(page, {
    path: `e2e-${tag}-paste-blocks.mdx`,
    title: `E2E Paste Blocks ${tag}`,
    content: 'Before the image.',
  });
  await page.goto(url.replace('/docs/', '/edit/'));

  await page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name: '源码', exact: true }).click();
  const source = page.locator('#doc-source');
  await source.click();
  await source.press('ControlOrMeta+End');
  await pasteImage(source, `source-${tag}.png`);
  await expectToast(page, '已插入图片');
  await expect(source).toHaveValue(/Before the image\.\s*!\[[^\]]*\]\([^)]+\)/);

  const previous = await setBlockEditor(page, true);
  try {
    await page.goto(blocksUrl.replace('/docs/', '/edit/'));
    await page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name: '块编辑', exact: true }).click();
    const prose = page.locator('.ns-prose');
    await prose.getByText('Before the image.').click();
    await pasteImage(prose, `blocks-${tag}.png`);
    await expect(prose.locator('.ns-opaque-image img')).toHaveCount(1);
    await expect(page.locator('.ns-upload-placeholder')).toHaveCount(0);
  } finally {
    await setBlockEditor(page, previous);
  }
});
