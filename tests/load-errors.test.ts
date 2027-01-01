// @vitest-environment happy-dom
import { createElement, type ReactElement } from 'react';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessReviewPanel } from '@/components/access-review-panel';
import { AdminGate } from '@/components/admin-gate';
import { AuditPanel } from '@/components/audit-panel';
import { AcceptInviteForm } from '@/components/auth-forms';
import { LoginPageView } from '@/components/auth-pages';
import { Editor } from '@/components/editor';
import { ProposalsView } from '@/components/proposals-view';
import { SpaceSettingsView } from '@/components/space-settings-view';
import { ApiError, apiErrorMessage, loadErrorMessage } from '@/lib/client/api';
import { editorDraftKey } from '@/lib/client/editor-drafts';
import { setSessionSnapshot } from '@/lib/client/session';
import type { SpaceSummary } from '@/lib/client/spaces';

const router = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/edit/main',
}));
/* happy-dom rejects a cancelled animation when a view is unmounted. */
MotionGlobalConfig.skipAnimations = true;

type Answer = { status?: number; body: unknown } | 'offline';
let route: (url: URL, method: string) => Answer;
let root: Root;
let container: HTMLElement;

const down: Answer = { status: 500, body: { error: 'internal_error', message: 'Request failed, see the server log' } };

beforeEach(() => {
  router.refresh.mockClear();
  sessionStorage.clear();
  setSessionSnapshot(null);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const answer = route(new URL(input, 'http://test.local'), init?.method ?? 'GET');
    if (answer === 'offline') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const render = (element: ReactElement) => root.render(element);
const text = () => container.textContent ?? '';
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);

async function until<T>(read: () => T): Promise<NonNullable<T>> {
  return vi.waitFor(
    () => {
      const value = read();
      if (!value) throw new Error(`not there yet: ${text().slice(0, 300)}`);
      return value;
    },
    { timeout: 10_000, interval: 20 },
  );
}

const shows = (words: string) => until(() => text().includes(words));
const retry = async () => (await until(() => button('重试'))).click();

const signedOut = { needsSetup: false, setupTokenConfigured: false, oauthProviders: [], signedIn: false, user: null };
const signedIn = {
  ...signedOut,
  signedIn: true,
  user: { id: 'u1', email: 'a@example.com', name: 'A', role: 'owner' as const },
};

describe('the wording of a refused request', () => {
  it.each([
    [401, 'unauthorized', 'Authentication required', '请先登录'],
    [403, 'forbidden', 'Space management permission required', '没有执行此操作的权限'],
    [404, 'not_found', 'Document or space not found', '内容不存在'],
    [409, 'has_children', 'a.mdx has child pages; move or delete them first', '还有子页面'],
    [429, 'too_many_requests', 'Too many requests', '操作过于频繁'],
    [500, 'internal_error', 'Request failed, see the server log', '服务器处理失败'],
  ])('is Chinese for %i %s', (status, error, message, expected) => {
    const shown = new ApiError(status, { error, message }).message;
    expect(shown).toContain(expected);
    expect(shown).not.toContain(message);
  });

  it('keeps what only the server can say', () => {
    expect(apiErrorMessage(409, { error: 'already_exists', message: 'A document already exists at 发布流程.mdx' })).toBe(
      '「发布流程.mdx」已经存在，请换一个名称或路径。',
    );
    expect(apiErrorMessage(400, { error: 'bad_request', message: 'Cannot remove the last active owner of this space' })).toBe(
      '空间至少要保留一个 Owner。',
    );
    expect(apiErrorMessage(422, { error: 'invalid_content', message: 'Frontmatter needs a non-empty string "title"' })).toBe(
      '内容格式不符合要求，没有保存。（详情：Frontmatter needs a non-empty string "title"）',
    );
    expect(apiErrorMessage(403, { error: 'forbidden', message: '该空间未开启块编辑，请改用源码编辑保存。' })).toBe(
      '该空间未开启块编辑，请改用源码编辑保存。',
    );
    expect(apiErrorMessage(409, { error: 'version_conflict', currentVersion: 3 })).toContain('现在是 v3');
    expect(apiErrorMessage(400, { error: 'bad_request', message: 'No path prefix covers space "team"', spacesWithoutPaths: ['team'] })).toBe(
      '路径前缀没有覆盖 team，这把 Key 读不到其中任何页面。填 * 放行所选空间的全部路径，或追加 team/*。',
    );
  });

  it('has a readable fallback for codes it does not know', () => {
    expect(apiErrorMessage(418, { error: 'teapot', message: 'I am a teapot' })).toBe('请求失败（状态码 418），请稍后重试。');
    expect(apiErrorMessage(502, {})).toBe('服务器处理失败，请稍后重试。');
    expect(apiErrorMessage(403, { error: 'constructor' })).toBe('你没有执行此操作的权限。');
    expect(loadErrorMessage(new TypeError('Failed to fetch'))).toBe('网络异常，请检查连接后重试。');
  });
});

describe('the editor', () => {
  const doc = { path: 'page.mdx', docId: 'doc-1', title: '页面', description: '', version: 2, content: '正文\n' };
  const healthy = (url: URL): Answer => {
    if (url.pathname === '/api/admin/spaces/main') return { body: { space: { slug: 'main', blockEditor: true } } };
    if (url.pathname === '/api/admin/doc/permissions') return { body: { effective: { viewer: { level: 'manager' } } } };
    if (url.pathname === '/api/admin/revisions') return { body: { revisions: [] } };
    if (url.pathname === '/api/stats') return { body: { docs: [] } };
    if (url.searchParams.has('path')) return { body: doc };
    return { body: { docs: [{ path: 'page.mdx', url: '/docs/main', title: '页面', version: 2 }], deleted: [] } };
  };
  const open = (startCreate = false) =>
    render(createElement(Editor, { initialUrl: '/docs/main', canRollback: true, startCreate, renderPreview: vi.fn() }));

  it.each([
    ['the page list', (url: URL) => url.pathname === '/api/admin/doc' && !url.searchParams.has('path'), false],
    ['the page', (url: URL) => url.pathname === '/api/admin/doc' && url.searchParams.has('path'), false],
    ['the list behind a new page', (url: URL) => url.pathname === '/api/admin/doc', true],
  ])('says so when %s does not arrive, and loads on retry', async (_name, fails, startCreate) => {
    let broken = true;
    route = (url) => (broken && fails(url) ? down : healthy(url));
    open(startCreate);
    await shows('没能载入空间 main 的文档');
    expect(text()).toContain('服务器处理失败');
    expect(text()).not.toContain('暂无可编辑文档');
    expect(text()).not.toContain('第一篇文档');

    broken = false;
    await retry();
    await until(() => container.querySelector('[aria-label="页面标题"], #new-doc-title'));
    expect(text()).not.toContain('没能载入');
  });

  it('does not take a failed settings request for block editing turned off', async () => {
    let broken = true;
    route = (url) => (broken && url.pathname === '/api/admin/spaces/main' ? 'offline' : healthy(url));
    sessionStorage.setItem(
      editorDraftKey('main', doc),
      JSON.stringify({ baseVersion: 2, content: '草稿\n', title: '页面', description: '', blocks: true }),
    );
    open();
    await shows('没能读取本空间的块编辑设置');
    await until(() => container.querySelector('[aria-label="编辑视图模式"] [aria-pressed="true"]'));

    broken = false;
    await retry();
    await until(() => container.querySelector('.ns-prose'));
    expect(button('块编辑')?.getAttribute('aria-pressed')).toBe('true');
    expect(text()).not.toContain('没能读取本空间的块编辑设置');
  });
});

describe('a proposal whose detail does not arrive', () => {
  it('stops spinning, says so and can be asked for again', async () => {
    let asked = 0;
    const summary = {
      id: 'proposal-1',
      spaceSlug: 'main',
      path: 'page.mdx',
      title: '改页面',
      status: 'pending',
      action: 'create',
      authorName: 'agent',
      baseVersion: null,
      createdAt: new Date(0).toISOString(),
    };
    route = (url) => {
      if (url.pathname === '/api/admin/session') return { body: signedIn };
      if (url.pathname === '/api/admin/spaces') return { body: { spaces: [] } };
      if (url.pathname === '/api/admin/proposals') {
        return { body: { proposals: [summary], counts: { all: 1, pending: 1, stale: 0, approved: 0, rejected: 0 } } };
      }
      if (url.pathname === '/api/admin/proposals/proposal-1') {
        asked += 1;
        return down;
      }
      return { body: { docs: [] } };
    };
    render(createElement(ProposalsView, {}));
    await shows('没能读取提案详情');
    expect(text()).not.toContain('正在加载提案');

    await retry();
    await until(() => asked === 2);
  });
});

describe('the audit panel', () => {
  it('does not call a failed request an empty log', async () => {
    let broken = true;
    route = () => (broken ? down : { body: { events: [], nextBefore: null } });
    render(createElement(AuditPanel, { spaceSlug: 'main' }));
    await shows('没能读取操作记录');
    expect(text()).not.toContain('暂无操作记录');

    broken = false;
    await retry();
    await shows('暂无操作记录');
  });
});

describe('the access review panel', () => {
  it('does not call a failed request no reviews', async () => {
    let broken = true;
    route = () => (broken ? down : { body: { reviews: [] } });
    render(createElement(AccessReviewPanel, { spaceSlug: 'main', onApproved: async () => {} }));
    await shows('没能读取访问复查记录');
    expect(text()).not.toContain('还没有发起过访问复查');

    broken = false;
    await retry();
    await shows('还没有发起过访问复查');
  });
});

describe('a session request that fails', () => {
  it.each([
    ['a guarded view', () => createElement(AdminGate, null, '受保护内容'), '受保护内容'],
    ['the sign-in page', () => createElement(LoginPageView), '登录 NextStian 工作区'],
  ])('ends the waiting on %s', async (_name, view, after) => {
    let broken = true;
    route = () => (broken ? down : { body: after === '受保护内容' ? signedIn : signedOut });
    render(view());
    await shows('没能读取账号状态');

    broken = false;
    await retry();
    await shows(after);
  });
});

describe('signing in on a guarded view', () => {
  it('asks for the page again, which was rendered for a visitor', async () => {
    let session: unknown = signedOut;
    route = (url, method) => {
      if (url.pathname === '/api/admin/session' && method === 'POST') {
        session = signedIn;
        return { body: { ok: true } };
      }
      return { body: session };
    };
    render(createElement(AdminGate, null, '正在载入空间配置…'));
    await shows('登录 NextStian 工作区');
    for (const [id, value] of [['login-email', 'a@example.com'], ['login-password', 'password-1']]) {
      const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    (await until(() => container.querySelector<HTMLButtonElement>('button[type="submit"]:not([disabled])'))).click();
    await until(() => router.refresh.mock.calls.length === 1);
  });
});

describe('checking an invitation', () => {
  it.each([
    ['the server fails', down, '服务器处理失败'],
    ['the network fails', 'offline' as const, '网络异常'],
  ])('does not call the link broken when %s', async (_name, failure, reason) => {
    let broken = true;
    route = () => (broken ? failure : { body: { valid: true, role: 'member' } });
    render(createElement(AcceptInviteForm, { token: 'invite-token' }));
    await shows('没能校验邀请链接');
    expect(text()).toContain(reason);
    expect(text()).not.toContain('邀请链接不可用');

    broken = false;
    await retry();
    await shows('接受团队邀请');
  });
});

describe('space settings that cannot be refreshed', () => {
  it('says the values shown may be old, until a retry succeeds', async () => {
    const space: SpaceSummary = {
      id: 'space_main',
      slug: 'main',
      name: 'Main',
      description: '',
      visibility: 'public',
      allowMcpWrite: true,
      blockEditor: false,
      createdBy: null,
      version: 1,
      docCount: 0,
      memberCount: 0,
      myRole: 'owner',
      canManage: true,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    let broken = true;
    route = (url) => {
      if (broken) return down;
      if (url.pathname === '/api/admin/spaces/main') return { body: { space } };
      if (url.pathname === '/api/admin/spaces/main/members') return { body: { members: [], availableUsers: [] } };
      return down;
    };
    render(
      createElement(SpaceSettingsView, {
        initialSpace: space,
        initialMembers: [],
        initialAvailableUsers: [],
        actorSiteRole: 'owner',
        actorUserId: 'u1',
        renderPreview: async () => ({ ok: false as const, error: 'not in this test' }),
      }),
    );
    const notice = () =>
      [...container.querySelectorAll('[role="alert"]')].find((item) => item.textContent?.includes('可能已过时'));
    await until(notice);

    broken = false;
    notice()!.querySelector('button')!.click();
    await until(() => !notice());
  });
});
