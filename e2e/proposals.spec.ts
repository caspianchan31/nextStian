import { docUrl, expect, expectToast, test } from './fixtures';

test('approves one proposal and rejects another', async ({ page, playwright, baseURL, tag }) => {
  const key = await page.request.post('/api/admin/keys', {
    data: {
      name: `e2e-propose-${tag}`,
      scopes: ['read', 'write'],
      pathPrefixes: ['content/docs/*'],
      spaceIds: ['space_main'],
      writeMode: 'propose',
    },
  });
  expect(key.status(), await key.text()).toBe(200);
  const { token } = (await key.json()) as { token: string };

  const approveTitle = `E2E Proposal Approve ${tag}`;
  const rejectTitle = `E2E Proposal Reject ${tag}`;
  const approvePath = `e2e-${tag}-approve.mdx`;
  const rejectPath = `e2e-${tag}-reject.mdx`;
  const agent = await playwright.request.newContext({
    baseURL,
    extraHTTPHeaders: { Authorization: `Bearer ${token}` },
  });
  try {
    for (const [path, title] of [
      [approvePath, approveTitle],
      [rejectPath, rejectTitle],
    ]) {
      const proposed = await agent.post('/api/v1/pages', {
        data: { space: 'main', path, title, content: `Proposed by an agent: ${title}.` },
      });
      expect(proposed.status(), await proposed.text()).toBe(201);
      expect(await proposed.json()).toMatchObject({ proposed: true });
    }
  } finally {
    await agent.dispose();
  }

  expect((await page.goto(docUrl(approvePath)))?.status()).toBe(404);

  await page.goto('/proposals');
  await page.getByRole('button', { name: new RegExp(approveTitle) }).click();
  await page.getByRole('button', { name: '批准并合并' }).click();
  await expectToast(page, '已批准并合并提案');

  await page.getByRole('button', { name: new RegExp(rejectTitle) }).click();
  await page.getByLabel('审批意见').fill('Please cite a source.');
  await page.getByRole('button', { name: '驳回', exact: true }).click();
  await expectToast(page, '已驳回该提案');

  await page.goto(docUrl(approvePath));
  await expect(page.getByRole('heading', { level: 1, name: approveTitle })).toBeVisible();
  expect((await page.goto(docUrl(rejectPath)))?.status()).toBe(404);
});
