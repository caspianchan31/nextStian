import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

/*
 * README screenshots from made-up demo data. Every name, team and number here is fictional.
 * Output goes to screenshots/ (uploaded by the workflow, not committed from CI).
 */
const OUT = path.resolve('screenshots');
const OWNER_STATE = 'e2e/.auth/screens-owner.json';
const EDITOR_STATE = 'e2e/.auth/screens-editor.json';
const OWNER = { name: 'Mia Chen', email: 'mia@example.com' };
const EDITOR = { name: 'Leo Wang', email: 'leo@example.com' };
const SPACE = 'team';

const PAGES: Array<{ path: string; title: string; description: string; content: string }> = [
  {
    path: 'index.mdx',
    title: '团队手册',
    description: '示例团队 Aurora 的工作手册：上手、发布、值班都在这里。',
    content: [
      '<Callout title="演示数据">',
      '本页的团队、人名和数字都是虚构的。',
      '</Callout>',
      '',
      '## 从哪里开始',
      '',
      '<Cards>',
      '<Card title="新人上手" href="/docs/team/onboarding" description="第一周要做的事" />',
      '<Card title="发布流程" href="/docs/team/release" description="从合并到上线" />',
      '<Card title="路线图" href="/docs/team/roadmap" description="本季度在做什么" />',
      '</Cards>',
      '',
      '## 常用入口',
      '',
      '| 要做的事 | 去哪里 |',
      '| --- | --- |',
      '| 找文档 | 按 ⌘K 搜索 |',
      '| 改文档 | 页面上的「编辑本页」 |',
      '| 让 AI 帮忙 | 在 AI 客户端里接入本站 |',
    ].join('\n'),
  },
  {
    path: 'release.mdx',
    title: '发布流程',
    description: '从合并到上线的每一步，以及出问题时怎么回滚。',
    content: [
      '## 流程总览',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[合并到 main] --> B[自动测试]',
      '  B --> C[预发环境验证]',
      '  C --> D{检查通过?}',
      '  D -- 是 --> E[灰度 10%]',
      '  E --> F[全量发布]',
      '  D -- 否 --> G[回滚并记录]',
      '```',
      '',
      '## 发布前检查',
      '',
      '- 变更说明已经写好',
      '- 数据库迁移可以回退',
      '- 当周值班同学已经知道',
      '',
      '| 阶段 | 负责人 | 通常耗时 |',
      '| --- | --- | --- |',
      '| 自动测试 | CI | 12 分钟 |',
      '| 预发验证 | 提交人 | 30 分钟 |',
      '| 灰度观察 | 值班 | 1 小时 |',
      '',
      '## 回滚',
      '',
      '在发布页点「回滚到上一版」，然后在 #release 频道说明原因。',
    ].join('\n'),
  },
  {
    path: 'onboarding.mdx',
    title: '新人上手',
    description: '第一周的安排和要找的人。',
    content: [
      '## 第一天',
      '',
      '领电脑、开通账号，和导师约一次 30 分钟的见面。',
      '',
      '## 第一周',
      '',
      '读完发布流程，跟一次值班，提交第一个改动。',
      '',
      '## 要找的人',
      '',
      '| 事情 | 联系人 |',
      '| --- | --- |',
      '| 账号和权限 | 运维组 |',
      '| 代码评审 | 导师 |',
      '| 发布 | 当周值班 |',
    ].join('\n'),
  },
  {
    path: 'roadmap.mdx',
    title: '路线图',
    description: '本季度的计划，每一行是一个页面。',
    content: '本季度在做的事。',
  },
];

const ROADMAP: Array<[string, string]> = [
  ['搜索支持拼音', '进行中'],
  ['移动端编辑', '未开始'],
  ['导出 PDF', '完成'],
  ['单点登录', '进行中'],
  ['页面模板', '未开始'],
];

type Theme = 'light' | 'dark' | 'sky';

async function newContext(browser: Browser, baseURL: string, storageState: string | undefined, theme: Theme) {
  const context = await browser.newContext({
    baseURL,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 },
    storageState: storageState ?? { cookies: [], origins: [] },
  });
  await context.addInitScript((value) => {
    try {
      window.localStorage.setItem('theme', value);
    } catch {}
  }, theme);
  if (theme === 'sky') await context.addCookies([{ name: 'nextstian-theme', value: 'sky', url: baseURL }]);
  return context;
}

/** Hides toasts and the blinking caret, waits for fonts, then saves `name.png`. */
async function shoot(page: Page, name: string, options: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } } = {}) {
  await page.addStyleTag({ content: '[data-sonner-toaster]{display:none!important} *{caret-color:transparent!important}' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), animations: 'disabled', ...options });
}

test.describe.configure({ mode: 'serial' });

test('README screenshots', async ({ browser, baseURL, playwright }) => {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(path.dirname(OWNER_STATE), { recursive: true });
  const contexts: BrowserContext[] = [];
  const open = async (state: string | undefined, theme: Theme) => {
    const context = await newContext(browser, baseURL!, state, theme);
    contexts.push(context);
    return context.newPage();
  };

  try {
    // First run: the owner account, then a second editor through an invite link.
    const setup = await open(undefined, 'light');
    await setup.goto('/setup');
    await setup.getByPlaceholder('粘贴 NEXTSTIAN_SETUP_TOKEN…').fill(process.env.E2E_SETUP_TOKEN!);
    await setup.getByLabel('管理员姓名').fill(OWNER.name);
    await setup.getByLabel('登录邮箱').fill(OWNER.email);
    await setup.getByPlaceholder('设置高强度密码…').fill(process.env.E2E_OWNER_PASSWORD!);
    await setup.getByRole('button', { name: '完成初始化并登录' }).click();
    await expect(setup).toHaveURL(/\/keys$/);
    await setup.context().storageState({ path: OWNER_STATE });

    await setup.goto('/team');
    await setup.getByLabel('绑定邮箱').fill(EDITOR.email);
    await setup.getByRole('group', { name: '选择对方能做什么' }).getByRole('button', { name: '编辑者' }).click();
    await setup.getByRole('button', { name: '生成邀请链接' }).click();
    const inviteLink = setup.locator('code').filter({ hasText: '/invite/' });
    await expect(inviteLink).toBeVisible();
    const guest = await open(undefined, 'light');
    await guest.goto((await inviteLink.textContent())!.trim());
    await guest.getByLabel('你的姓名').fill(EDITOR.name);
    await guest.getByPlaceholder('设置高强度密码…').fill(`Editor-${Date.now()}-demo`);
    await guest.getByRole('button', { name: '创建账号并登录' }).click();
    await expect(guest).toHaveURL(/\/docs\/main$/);
    await guest.context().storageState({ path: EDITOR_STATE });

    // Demo space and pages.
    const api = setup.request;
    const created = await api.post('/api/admin/spaces', {
      data: { slug: SPACE, name: '团队手册', description: '示例团队 Aurora 的工作手册', visibility: 'internal' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const spaceId = ((await created.json()) as { space: { id: string } }).space.id;
    const member = await api.post(`/api/admin/spaces/${SPACE}/members`, { data: { email: EDITOR.email, role: 'editor' } });
    expect(member.status(), await member.text()).toBe(201);
    const ids: Record<string, string> = {};
    for (const doc of PAGES) {
      const response = await api.post('/api/v1/pages', { data: { space: SPACE, ...doc } });
      expect(response.status(), await response.text()).toBe(201);
      ids[doc.path] = ((await response.json()) as { docId: string }).docId;
    }

    // Database: the roadmap page becomes a table, then gets a board view.
    const owner = await open(OWNER_STATE, 'light');
    await owner.goto(`/docs/${SPACE}/roadmap`);
    await owner.getByRole('button', { name: '转为数据库' }).click();
    const database = owner.getByRole('region', { name: '路线图 数据库' });
    await expect(database.getByRole('columnheader', { name: '状态' })).toBeVisible();
    for (const [title, status] of ROADMAP) {
      await database.getByRole('button', { name: '新建一行' }).click();
      await database.getByRole('textbox', { name: '新页面的标题' }).fill(title);
      await database.getByRole('button', { name: '创建', exact: true }).click();
      const row = database.getByRole('row').filter({ hasText: title });
      await expect(row).toBeVisible();
      await row.getByRole('combobox', { name: '状态' }).selectOption(status);
    }
    await expect(database.getByText(`共 ${ROADMAP.length} 行`)).toBeVisible();
    await shoot(owner, 'database-table');
    await database.getByRole('button', { name: '新建视图' }).click();
    await database.getByRole('button', { name: '看板', exact: true }).click();
    await expect(database.getByRole('region', { name: '进行中（2）' })).toBeVisible();
    await shoot(owner, 'database-board');

    // Reading, light and dark.
    await owner.goto(`/docs/${SPACE}/release`);
    await expect(owner.getByRole('heading', { level: 1, name: '发布流程' })).toBeVisible();
    await expect(owner.locator('.nextstian-mermaid-block svg[id]').first()).toBeVisible();
    await shoot(owner, 'docs-light');
    const dark = await open(OWNER_STATE, 'dark');
    await dark.goto(`/docs/${SPACE}/release`);
    await expect(dark.locator('html')).toHaveClass(/(^|\s)dark(\s|$)/);
    await expect(dark.locator('.nextstian-mermaid-block svg[id]').first()).toBeVisible();
    await shoot(dark, 'docs-dark');

    // Block editor with the slash menu open.
    await owner.goto(`/edit/${SPACE}/onboarding`);
    const prose = owner.locator('.ns-prose');
    await expect(prose).toBeVisible();
    await prose.getByText('读完发布流程，跟一次值班，提交第一个改动。').click();
    await owner.keyboard.press('End');
    await owner.keyboard.press('Enter');
    await owner.keyboard.type('/');
    await expect(owner.getByRole('listbox', { name: '插入内容块' })).toBeVisible();
    await shoot(owner, 'block-editor');
    await owner.keyboard.press('Escape');
    await owner.keyboard.press('Backspace');
    await owner.keyboard.press('Backspace');
    await expect(owner.getByRole('status', { name: '保存状态' })).toHaveAttribute('data-state', /saved|synced/);

    // Realtime collaboration: two people in one page.
    const editor = await open(EDITOR_STATE, 'light');
    for (const view of [owner, editor]) {
      await view.goto(`/edit/${SPACE}/onboarding`);
      await expect(view.getByRole('status', { name: '多人编辑状态' })).toHaveAttribute('data-state', 'live');
    }
    await editor.locator('.ns-prose').getByText('领电脑、开通账号，和导师约一次 30 分钟的见面。').click();
    await editor.keyboard.press('End');
    await editor.keyboard.insertText('导师名单在群公告里。');
    await owner.locator('.ns-prose').getByText('读完发布流程，跟一次值班，提交第一个改动。').click();
    await owner.keyboard.press('End');
    await owner.keyboard.insertText('有问题随时在频道里问。');
    await expect(owner.getByRole('list', { name: '正在编辑的人' })).toContainText(EDITOR.name);
    await expect(owner.locator('.ns-prose .ns-caret-label', { hasText: EDITOR.name })).toBeVisible();
    await shoot(owner, 'realtime');
    await expect(owner.getByRole('status', { name: '保存状态' })).toHaveAttribute('data-state', 'synced');
    await editor.close();

    // Proposal from an AI agent holding a propose-mode key, reviewed as a diff.
    const key = await api.post('/api/admin/keys', {
      data: { name: 'Claude Code', scopes: ['read', 'write'], pathPrefixes: ['content/docs/*'], spaceIds: [spaceId], writeMode: 'propose' },
    });
    expect(key.status(), await key.text()).toBe(200);
    const { token } = (await key.json()) as { token: string };
    const agent = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    try {
      const read = await agent.get(`/api/v1/pages/${ids['release.mdx']}`, { params: { space: SPACE } });
      expect(read.status(), await read.text()).toBe(200);
      const current = ((await read.json()) as { page: { content: string; version: number } }).page;
      const content = current.content
        .replace('- 当周值班同学已经知道', '- 当周值班同学已经知道\n- 监控面板和告警阈值已经确认')
        .replace('| 灰度观察 | 值班 | 1 小时 |', '| 灰度观察 | 值班 | 2 小时，覆盖一次流量高峰 |');
      const proposed = await agent.put(`/api/v1/pages/${ids['release.mdx']}`, {
        data: { space: SPACE, content, expectedVersion: current.version, summary: '补充监控检查，延长灰度观察' },
      });
      expect(proposed.status(), await proposed.text()).toBe(200);
      expect(await proposed.json()).toMatchObject({ proposed: true });
    } finally {
      await agent.dispose();
    }
    await owner.goto(`/proposals?space=${SPACE}`);
    await owner.getByRole('button', { name: /发布流程/ }).first().click();
    await expect(owner.getByRole('button', { name: '批准并合并' })).toBeVisible();
    await shoot(owner, 'proposals');

    // Connect an AI client, and pairing-code consent for an agent without a browser.
    await owner.goto('/keys#connect');
    const panel = owner.getByRole('region', { name: '接入 AI 客户端' });
    await panel.scrollIntoViewIfNeeded();
    await expect(panel).toBeVisible();
    await owner.waitForTimeout(800);
    await panel.screenshot({ path: path.join(OUT, 'connect-ai.png'), animations: 'disabled' });

    const pairing = await owner.request.post('/api/oauth/device_authorization', {
      form: { client_name: 'Codex (cloud)', scope: 'read write' },
    });
    expect(pairing.status(), await pairing.text()).toBe(200);
    const { verification_uri_complete: verify } = (await pairing.json()) as { verification_uri_complete: string };
    await owner.goto(new URL(verify).pathname + new URL(verify).search);
    await expect(owner.getByRole('heading', { level: 1 })).toContainText('Codex');
    await shoot(owner, 'device-pairing');

    // Sky theme on a demo page. The Sky home page embeds a fixed product image, so it is not used here.
    const sky = await open(OWNER_STATE, 'sky');
    await sky.goto(`/docs/${SPACE}`);
    await expect(sky.locator('html')).toHaveClass(/(^|\s)sky(\s|$)/);
    await expect(sky.getByRole('heading', { level: 1, name: '团队手册' })).toBeVisible();
    await shoot(sky, 'sky-theme');

    // Social preview, 1280×640, built from the light reading shot.
    const hero = readFileSync(path.join(OUT, 'docs-light.png')).toString('base64');
    const card = await browser.newPage({ viewport: { width: 1280, height: 640 } });
    await card.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0}
      body{width:1280px;height:640px;overflow:hidden;font-family:Inter,'Noto Sans CJK SC',sans-serif;
        background:radial-gradient(circle at 18% 20%,#e0ecff 0,#f5f7fb 45%,#eef1f6 100%);color:#0f172a}
      .text{position:absolute;left:72px;top:96px;width:470px}
      h1{font-size:76px;font-weight:800;letter-spacing:-2px}
      h1 span{color:#2563eb}
      p{margin-top:22px;font-size:28px;line-height:1.38;color:#334155}
      ul{list-style:none;padding:0;margin-top:34px;display:flex;flex-wrap:wrap;gap:10px}
      li{font-size:19px;padding:8px 14px;border-radius:999px;background:#fff;border:1px solid #dbe3ef;color:#1e293b}
      .shot{position:absolute;left:600px;top:84px;width:900px;border-radius:16px;overflow:hidden;
        box-shadow:0 30px 80px rgba(15,23,42,.22),0 0 0 1px rgba(15,23,42,.08)}
      .shot img{display:block;width:100%}
    </style></head><body>
      <div class="text"><h1>NextStian<span>.</span></h1>
        <p>Self-hosted docs and knowledge base that your team and AI agents edit together.</p>
        <ul><li>Block editor</li><li>Database views</li><li>AI proposal review</li><li>20 MCP tools</li><li>AGPL-3.0</li></ul></div>
      <div class="shot"><img src="data:image/png;base64,${hero}"></div>
    </body></html>`);
    await card.evaluate(() => document.fonts.ready);
    await card.screenshot({ path: path.join(OUT, 'social-preview.png') });
    await card.close();
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
