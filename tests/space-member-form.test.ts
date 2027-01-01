// @vitest-environment happy-dom
import { createElement } from 'react';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpaceSettingsView } from '@/components/space-settings-view';
import { describeSpaceAccess } from '@/lib/client/invite-access';
import type { SpaceSummary } from '@/lib/client/spaces';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/spaces/team',
}));
MotionGlobalConfig.skipAnimations = true;

const space: SpaceSummary = {
  id: 'space_team',
  slug: 'team',
  name: 'Team',
  description: '',
  visibility: 'private',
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
const bob = { id: 'u2', name: 'Bob', email: 'bob@example.com', role: 'member' as const };
let root: Root;
let container: HTMLElement;
let sent: Array<Record<string, unknown>>;

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    if (url.pathname === '/api/admin/spaces/team') return Response.json({ space });
    if (url.pathname === '/api/admin/spaces/team/members' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      const now = new Date(0).toISOString();
      return Response.json(
        { member: { userId: bob.id, name: bob.name, email: bob.email, siteRole: 'member', role: body.role, isSiteOwner: false, createdAt: now, updatedAt: now } },
        { status: 201 },
      );
    }
    if (url.pathname === '/api/admin/spaces/team/members') return Response.json({ members: [], availableUsers: [bob] });
    return Response.json({ error: 'internal_error', message: 'not in this test' }, { status: 500 });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

async function button(label: string) {
  return vi.waitFor(() => {
    const found = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
    if (!found) throw new Error(`no button ${label}`);
    return found;
  });
}

async function openAddMember() {
  root.render(
    createElement(SpaceSettingsView, {
      initialSpace: space,
      initialMembers: [],
      initialAvailableUsers: [bob],
      actorSiteRole: 'owner',
      actorUserId: 'u1',
      renderPreview: async () => ({ ok: false as const, error: 'not in this test' }),
    }),
  );
  (await button('添加空间成员')).click();
  return vi.waitFor(() => {
    const select = [...document.querySelectorAll('[role="dialog"] select')].find((item) =>
      [...(item as HTMLSelectElement).options].some((option) => option.value === 'viewer'),
    );
    if (!select) throw new Error('no role picker');
    return select as HTMLSelectElement;
  });
}

async function pick(name: string) {
  const option = await vi.waitFor(() => {
    const found = [...document.querySelectorAll('[role="dialog"] [cmdk-item]')].find((item) => item.textContent?.includes(name));
    if (!found) throw new Error(`no option ${name}`);
    return found as HTMLElement;
  });
  option.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(`已选：${name}`));
}

describe('the add member form', () => {
  it('adds a read-only member when the role is left alone', async () => {
    const rolePicker = await openAddMember();
    expect(rolePicker.value).toBe('viewer');
    await vi.waitFor(() => expect(document.body.textContent).toContain(describeSpaceAccess('viewer', 'team')));
    expect((await button('添加成员')).disabled).toBe(true);

    await pick('Bob');
    (await button('添加成员')).click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ userId: bob.id, role: 'viewer' });
  });

  it('adds an editor when editing is chosen', async () => {
    const rolePicker = await openAddMember();
    rolePicker.value = 'editor';
    rolePicker.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(document.body.textContent).toContain(describeSpaceAccess('editor', 'team')));

    await pick('Bob');
    (await button('添加成员')).click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ userId: bob.id, role: 'editor' });
  });

  it('searches members by email and points to invitations for someone new', async () => {
    await openAddMember();
    const search = document.querySelector('[role="dialog"] [cmdk-input]') as HTMLInputElement;
    expect(document.activeElement).toBe(search);

    const type = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('bob@example');
    await vi.waitFor(() => expect(document.querySelectorAll('[role="dialog"] [cmdk-item]')).toHaveLength(1));
    type('nobody@example.com');
    await vi.waitFor(() => expect(document.querySelectorAll('[role="dialog"] [cmdk-item]')).toHaveLength(0));
    const invite = document.querySelector('[role="dialog"] a[href="/keys"]');
    expect(invite?.textContent).toBe('API Key 与成员管理');
  });
});
