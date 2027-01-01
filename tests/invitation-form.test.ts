// @vitest-environment happy-dom
import { createElement } from 'react';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeysManager } from '@/components/keys-manager';
import { TeamManager } from '@/components/team-manager';
import { INVITE_ACCESS_TEXT } from '@/lib/client/invite-access';
import { setSessionSnapshot } from '@/lib/client/session';
import { isLegacyTeamLink } from '@/lib/client/team-links';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/keys',
}));
MotionGlobalConfig.skipAnimations = true;

const signedIn = {
  needsSetup: false,
  setupTokenConfigured: false,
  oauthProviders: [],
  signedIn: true,
  user: { id: 'u1', email: 'owner@example.com', name: 'Owner', role: 'owner' as const },
};
let root: Root;
let container: HTMLElement;
let sent: Array<Record<string, unknown>>;

beforeEach(() => {
  sent = [];
  setSessionSnapshot(signedIn);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    let body: unknown = { keys: [], users: [], invitations: [], spaces: [], clients: [], ...signedIn };
    if (url.pathname === '/api/admin/invitations' && init?.method === 'POST') {
      const input = JSON.parse(String(init.body));
      sent.push(input);
      body = {
        token: 'inv_test',
        invitePath: '/invite/inv_test',
        invitation: { email: null, role: input.role, spaceRole: input.spaceRole },
      };
    }
    return new Response(JSON.stringify(body), { status: 200 });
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
    const found = [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
    if (!found) throw new Error(`no button ${label}`);
    return found;
  });
}

describe('the invitation form', () => {
  it.each([
    ['viewer', []],
    ['editor', [INVITE_ACCESS_TEXT.editor.label]],
  ] as const)('invites a %s and says what they can do', async (spaceRole, clicks) => {
    root.render(createElement(TeamManager));
    for (const label of clicks) (await button(label)).click();
    await vi.waitFor(() => expect(container.textContent).toContain(INVITE_ACCESS_TEXT[spaceRole].description));
    (await button('生成邀请链接')).click();

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ role: 'member', spaceRole });
  });
});

describe('the team page split', () => {
  it('leaves invitations off the keys page and points admins to the team page', async () => {
    root.render(createElement(KeysManager, {}));
    await vi.waitFor(() => expect(container.querySelector('a[href="/team"]')?.textContent).toBe('团队成员'));
    expect(container.textContent).not.toContain('生成邀请链接');
  });

  it('shows nothing to a member', async () => {
    setSessionSnapshot({ ...signedIn, user: { ...signedIn.user, role: 'member' as const } });
    root.render(createElement(TeamManager));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.textContent).toBe('');
  });

  it.each([
    [{ hash: '#members' }, true],
    [{ hash: '#invitations' }, true],
    [{ tab: 'team' }, true],
    [{ section: 'Invite' }, true],
    [{ hash: '#connect' }, false],
    [{ tab: 'keys' }, false],
    [{}, false],
  ])('treats %o as an old team link: %s', (link, expected) => {
    expect(isLegacyTeamLink(link)).toBe(expected);
  });
});
