// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthGrantList, parseDirectories, saveErrorMessage } from '@/components/oauth-grants-panel';
import type { OAuthGrantSummary } from '@/lib/auth/oauth';
import { ApiError } from '@/lib/client/api';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const grant = (overrides: Partial<OAuthGrantSummary> = {}): OAuthGrantSummary => ({
  id: 'g1',
  client: { id: 'c1', name: 'Claude Desktop', redirectUris: ['https://claude.example/callback'] },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
  lastUsedAt: null,
  requested: { scopes: ['read', 'write', 'delete'], pathPrefixes: [], writeMode: 'direct' },
  spaceIds: ['s1'],
  scopes: ['read', 'write'],
  writeMode: 'propose',
  pathPrefixes: ['guides'],
  options: {
    scopes: ['read', 'write', 'delete'],
    spaces: [
      { id: 's1', slug: 'main', name: '主空间', writable: true },
      { id: 's2', slug: 'team', name: '团队', writable: false },
    ],
    expiresInDays: [7, 30, 90],
  },
  ...overrides,
});

let root: Root;
let container: HTMLElement;
let calls: Array<{ method: string; body: Record<string, unknown> | null }>;
let listed: OAuthGrantSummary[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  listed = [];
  vi.stubGlobal('fetch', async (_input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, body });
    if (method === 'PATCH') return Response.json({ grant: { ...grant(), ...body, expiresAt: '2027-01-30T00:00:00.000Z' } });
    if (method === 'DELETE') return Response.json({ grant: { id: body.id, revokedAt: '2026-12-31T00:00:00.000Z' } });
    return Response.json({ grants: listed });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const text = () => container.textContent ?? '';
const button = (label: string) => {
  const found = [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
};
const input = (name: string, value?: string) => {
  const found = [...container.querySelectorAll<HTMLInputElement>(`input[name$="${name}"]`)].find(
    (item) => value === undefined || item.value === value,
  );
  if (!found) throw new Error(`no input ${name}=${value}`);
  return found;
};

describe('OAuth grants panel', () => {
  it('says so when the user has not authorized any app', async () => {
    await act(async () => root.render(createElement(OAuthGrantList)));
    await vi.waitFor(() => expect(text()).toContain('你还没有授权过任何应用'));
  });

  it('shows each app with its current choices', async () => {
    listed = [grant(), grant({ id: 'g2', expiresAt: null, requested: { scopes: ['read'], pathPrefixes: [], writeMode: 'direct' }, scopes: ['read'], pathPrefixes: [] })];
    await act(async () => root.render(createElement(OAuthGrantList)));
    await vi.waitFor(() => expect(text()).toContain('Claude Desktop'));
    expect(text()).toContain('名称由应用自己填写');
    expect(text()).toContain('https://claude.example/callback');
    expect(text()).toContain('主空间');
    expect(text()).toContain('新建与修改页面');
    expect(text()).toContain('先提交提案');
    expect(text()).toContain('guides/');
    expect(text()).toContain('到期时间');
    expect(text()).toContain('旧授权：续期自动顺延，修改后按所选有效期');
    expect(text()).toContain('全部页面');
    expect(container.querySelectorAll('dt')).toHaveLength(4 + 3);
  });

  it('edits within the offered options and sends the chosen values', async () => {
    await act(async () => root.render(createElement(OAuthGrantList, { initialGrants: [grant()] })));
    await act(async () => button('修改').click());

    expect(input('spaceIds', 's1').checked).toBe(true);
    expect(input('spaceIds', 's2').checked).toBe(false);
    expect(input('scopes', 'read').disabled).toBe(true);
    expect(input('scopes', 'write').checked).toBe(true);
    expect(input('scopes', 'delete').checked).toBe(false);
    expect(container.querySelector('input[value="tree"]')).toBeNull();
    expect(input('writeMode', 'propose').checked).toBe(true);
    expect(input('expiresInDays', 'keep').checked).toBe(true);

    await act(async () => input('spaceIds', 's2').click());
    await act(async () => input('scopes', 'write').click());
    await act(async () => input('expiresInDays', '7').click());
    await act(async () => button('保存').click());
    await vi.waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true));
    expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({
      id: 'g1',
      spaceIds: ['s1', 's2'],
      scopes: ['read'],
      writeMode: 'propose',
      pathPrefixes: ['guides'],
      expiresInDays: 7,
    });
  });

  it('hides write options for read-only apps and offers no "keep" for old grants', async () => {
    const old = grant({ expiresAt: null, requested: { scopes: ['read'], pathPrefixes: ['docs'], writeMode: 'direct' }, scopes: ['read'], options: { ...grant().options, scopes: ['read'] } });
    await act(async () => root.render(createElement(OAuthGrantList, { initialGrants: [old] })));
    await act(async () => button('修改').click());
    expect(container.querySelector('input[name$="writeMode"]')).toBeNull();
    expect(container.querySelector('input[value="keep"]')).toBeNull();
    expect(input('expiresInDays', '30').checked).toBe(true);
    expect(text()).toContain('只能在这些目录内选');
  });

  it('only offers proposals when the app asked for proposals', async () => {
    const proposing = grant({ requested: { scopes: ['read', 'write'], pathPrefixes: [], writeMode: 'propose' } });
    await act(async () => root.render(createElement(OAuthGrantList, { initialGrants: [proposing] })));
    await act(async () => button('修改').click());
    expect(container.querySelector('input[value="direct"]')).toBeNull();
    expect(input('writeMode', 'propose').checked).toBe(true);
  });

  it('revokes after a second click and drops the card', async () => {
    await act(async () => root.render(createElement(OAuthGrantList, { initialGrants: [grant()] })));
    await act(async () => button('撤销').click());
    expect(calls).toHaveLength(0);
    await act(async () => button('再次点击确认撤销').click());
    await vi.waitFor(() => expect(text()).toContain('你还没有授权过任何应用'));
    expect(calls).toEqual([{ method: 'DELETE', body: { id: 'g1' } }]);
  });

  it('parses directory lists', () => {
    expect(parseDirectories(' /guides/, api，guides\nteam/notes ')).toEqual(['guides', 'api', 'team/notes']);
    expect(parseDirectories('  ')).toEqual([]);
  });

  it('explains a refused directory in plain words', () => {
    const format = new ApiError(400, { error: 'bad_request', message: 'path_prefix must be a directory inside the space', field: 'pathPrefixes' } as never);
    expect(saveErrorMessage(format)).toContain('不要带 content/docs');
    const outside = new ApiError(403, { error: 'forbidden', message: 'outside', field: 'pathPrefixes' } as never);
    expect(saveErrorMessage(outside)).toBe('目录超出了应用申请的页面范围。');
  });
});
