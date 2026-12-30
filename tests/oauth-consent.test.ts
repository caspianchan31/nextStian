import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authorizeGET, POST as authorizePOST } from '@/app/api/oauth/authorize/route';
import { ImportExportPanel } from '@/components/import-export-panel';
import * as betterAuthModule from '@/lib/auth/better-auth';
import { redeemAuthorizationCode, registerOAuthClient, verifyOAuthAccessToken } from '@/lib/auth/oauth';
import * as principalModule from '@/lib/auth/principal';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { DocsError } from '@/lib/errors';

const ORIGIN = 'http://127.0.0.1:3000';
const REDIRECT = 'http://127.0.0.1:43140/callback';
const VERIFIER = 'consent-verifier-' + 'y'.repeat(40);
const user = createUserPrincipal({ id: 'consent-user', email: 'member@example.com', name: '王小明', role: 'member' });

let db: AppDb;

function unescapeHtml(value: string) {
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name]!);
}

async function authorizeUrl(params: Record<string, string> = {}, clientName = 'MCP Desktop') {
  const client = await registerOAuthClient({ name: clientName, redirectUris: [REDIRECT] });
  const query = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'read write',
    state: 'st',
    ...params,
  });
  return { client, url: `${ORIGIN}/api/oauth/authorize?${query}` };
}

async function openConsent(url: string) {
  const response = await authorizeGET(new Request(url, { headers: { host: '127.0.0.1:3000', accept: 'text/html' } }));
  const html = await response.text();
  const form = new URLSearchParams();
  for (const match of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) {
    form.append(unescapeHtml(match[1]), unescapeHtml(match[2]));
  }
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  return { response, html, form, cookie };
}

function submit(url: string, form: URLSearchParams, decision: string, options: { cookie?: string; accept?: string } = {}) {
  const body = new URLSearchParams(form);
  body.set('decision', decision);
  return authorizePOST(new Request(url, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3000',
      origin: ORIGIN,
      'content-type': 'application/x-www-form-urlencoded',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.accept ? { accept: options.accept } : {}),
    },
    body,
  }));
}

const spaceLine = (html: string, slug: string) => new RegExp(`<span class="muted">${slug}</span> · (.*?)</li>`).exec(html)?.[1] ?? '';

describe('OAuth consent page', () => {
  beforeEach(async () => {
    db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await db.insert(schema.user).values({ id: user.userId, name: user.name, email: user.email, role: 'member' });
    await db.insert(schema.spaces).values([
      { id: 'space_team', slug: 'team', name: '产品团队', visibility: 'private' },
      { id: 'space_frozen', slug: 'frozen', name: '归档', visibility: 'internal', allowMcpWrite: false },
      { id: 'space_hidden', slug: 'hidden', name: '别人的空间', visibility: 'private' },
    ]);
    await db.insert(schema.spaceMembers).values([
      { spaceId: 'space_team', userId: user.userId, role: 'editor' },
      { spaceId: 'space_frozen', userId: user.userId, role: 'editor' },
    ]);
    vi.spyOn(principalModule, 'requireUser').mockResolvedValue(user);
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => closeDb());

  it('lists the account, callback, spaces, paths and write mode that approval grants', async () => {
    const { client, url } = await authorizeUrl({ path_prefix: 'guides/*' }, '<b>Agent</b>');
    const { response, html, form, cookie } = await openConsent(url);
    expect(response.status).toBe(200);
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain('name="viewport" content="width=device-width, initial-scale=1"');
    expect(html).toContain('name="color-scheme" content="light dark"');
    expect(html).toContain('&lt;b&gt;Agent&lt;/b&gt;');
    expect(html).not.toContain('<b>Agent</b>');
    expect(html).toContain('<p class="host">127.0.0.1:43140</p>');
    expect(html).toContain(user.email);
    expect(html).toContain('value="switch">换账号');
    expect(html).toContain('直接写入');
    expect(html).toContain('新建和修改页面');
    expect(html).not.toContain('删除页面</li>');
    expect(html).toContain('可访问的空间（3 个）');
    expect(spaceLine(html, 'team')).toContain('可读写');
    expect(spaceLine(html, 'team')).toContain('<code>guides</code>');
    expect(spaceLine(html, 'main')).toContain('你在该空间没有编辑权限');
    expect(spaceLine(html, 'frozen')).toContain('已关闭 API 和 MCP 写入');
    expect(html).not.toContain('别人的空间');

    const approved = await submit(url, form, 'approve', { cookie, accept: 'text/html' });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER });
    const principal = await verifyOAuthAccessToken(tokens.access_token);
    expect([...principal!.spaceIds].sort()).toEqual(['space_frozen', 'space_main', 'space_team']);
    expect(principal!.pathPrefixes).toContain('space:space_team:guides');
    expect(principal!.writeMode).toBe('direct');
  });

  it('describes proposal mode without offering direct destructive actions', async () => {
    const { url } = await authorizeUrl({ scope: 'read write delete', write_mode: 'propose' });
    const { html } = await openConsent(url);
    expect(html).toContain('提交编辑提案');
    expect(html).not.toContain('<li>删除页面</li>');
    expect(spaceLine(html, 'team')).toContain('可提交提案');
  });

  it('shows Chinese error pages to browsers and keeps JSON for other clients', async () => {
    const { url } = await authorizeUrl();
    const { form } = await openConsent(url);

    const expired = await submit(url, form, 'approve', { accept: 'text/html,application/xhtml+xml' });
    expect(expired.status).toBe(400);
    expect(expired.headers.get('content-type')).toContain('text/html');
    const page = await expired.text();
    expect(page).toContain('授权页已过期');
    expect(page).toContain('重新打开授权页');

    const json = await submit(url, form, 'approve');
    expect(await json.json()).toMatchObject({ error: 'forbidden' });
  });

  it('refuses approval when the signed-in account differs from the one shown', async () => {
    const { url } = await authorizeUrl();
    const { form, cookie } = await openConsent(url);
    form.set('account', 'someone-else');
    const response = await submit(url, form, 'approve', { cookie, accept: 'text/html' });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('登录账号已经变化');
    expect(await db.select().from(schema.oauthAuthorizationCodes)).toHaveLength(0);
  });

  it('signs out and returns to the same request when switching accounts', async () => {
    const signOut = vi.fn().mockResolvedValue(new Response(null, { headers: { 'set-cookie': 'better-auth.session_token=; Max-Age=0' } }));
    vi.spyOn(betterAuthModule, 'getAuth').mockResolvedValue({ api: { signOut } } as never);
    const { client, url } = await authorizeUrl({ path_prefix: 'guides' });
    const { form, cookie } = await openConsent(url);
    const response = await submit(url, form, 'switch', { cookie, accept: 'text/html' });
    expect(response.status).toBe(303);
    expect(signOut).toHaveBeenCalledOnce();
    expect(response.headers.get('set-cookie')).toContain('better-auth.session_token=');
    const login = new URL(response.headers.get('location')!);
    expect(login.pathname).toBe('/login');
    const back = new URL(login.searchParams.get('oauth_return')!);
    expect(back.pathname).toBe('/api/oauth/authorize');
    expect(back.searchParams.get('client_id')).toBe(client.clientId);
    expect(back.searchParams.getAll('path_prefix')).toEqual(['guides']);
    expect(back.searchParams.has('consent_token')).toBe(false);
  });

  it('sends a browser back to login when the session ended before approval', async () => {
    const { url } = await authorizeUrl();
    const { form, cookie } = await openConsent(url);
    vi.spyOn(principalModule, 'requireUser').mockRejectedValue(new DocsError('unauthorized', 'Sign in with your account first'));
    const response = await submit(url, form, 'approve', { cookie, accept: 'text/html' });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location')!).pathname).toBe('/login');
  });

  it('offers only account switching when no space is readable', async () => {
    await db.delete(schema.spaceMembers);
    await db.update(schema.spaces).set({ visibility: 'private' });
    const { url } = await authorizeUrl();
    const { response, html } = await openConsent(url);
    expect(response.status).toBe(403);
    expect(html).toContain('这个账号无法授权');
    expect(html).toContain('value="switch">换账号');
    expect(html).not.toContain('value="approve"');
  });
});

describe('import and export panel', () => {
  it('is hidden without a manageable space and says what the ZIP leaves out', () => {
    expect(renderToStaticMarkup(createElement(ImportExportPanel, { spaces: [] }))).toBe('');
    const html = renderToStaticMarkup(createElement(ImportExportPanel, { spaces: [{ slug: 'team', name: '产品团队' }] }));
    expect(html).toContain('不能当作备份');
    expect(html).toContain('不含图片和附件、版本历史、页面权限');
  });
});
