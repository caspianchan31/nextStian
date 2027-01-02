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
import { importExportHref, isLegacyImportExportLink } from '@/lib/client/import-export-links';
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

const spaceLine = (html: string, slug: string) => new RegExp(`<span class="muted">${slug} · (.*?)</span>`).exec(html)?.[1] ?? '';
const checked = (html: string, name: string, value: string) =>
  new RegExp(`name="${name}" value="${value}" checked`).test(html);

async function approve(url: string, choice: Record<string, string | string[]>) {
  const { form, cookie } = await openConsent(url);
  for (const [key, value] of Object.entries(choice)) {
    for (const item of Array.isArray(value) ? value : [value]) form.append(key, item);
  }
  return submit(url, form, 'approve', { cookie, accept: 'text/html' });
}

async function redeem(response: Response, clientId: string) {
  const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
  const tokens = await redeemAuthorizationCode({ code, clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER });
  return { tokens, principal: await verifyOAuthAccessToken(tokens.access_token) };
}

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

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(async () => closeDb());

  it('shows the account, callback and choices with safe defaults', async () => {
    const { url } = await authorizeUrl({ path_prefix: 'guides/*', scope: 'read write tree delete' }, '<b>Agent</b>');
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
    expect(html).toContain('<code>guides</code>');
    expect(spaceLine(html, 'team')).toContain('可按下面的权限写入');
    expect(spaceLine(html, 'main')).toContain('你在该空间没有编辑权限');
    expect(spaceLine(html, 'frozen')).toContain('已关闭 API 和 MCP 写入');
    expect(html).not.toContain('别人的空间');
    for (const id of ['space_main', 'space_team', 'space_frozen']) expect(checked(html, 'grant_space', id)).toBe(false);
    expect(html).toContain('name="grant_scope_read" value="read" checked disabled');
    expect(checked(html, 'grant_scope', 'write')).toBe(true);
    expect(checked(html, 'grant_scope', 'tree')).toBe(true);
    expect(html).toContain('name="grant_scope" value="delete"');
    expect(checked(html, 'grant_scope', 'delete')).toBe(false);
    expect(checked(html, 'grant_write_mode', 'propose')).toBe(true);
    expect(checked(html, 'grant_write_mode', 'direct')).toBe(false);
    expect(checked(html, 'grant_days', '30')).toBe(true);

    const refused = await submit(url, form, 'approve', { cookie, accept: 'text/html' });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('请至少选择一个空间');
    expect(await db.select().from(schema.oauthAuthorizationCodes)).toHaveLength(0);
  });

  it('grants only what the user ticked, defaulting to proposals and 30 days', async () => {
    const { client, url } = await authorizeUrl({ path_prefix: 'guides/*', scope: 'read write tree delete' });
    const before = Date.now();
    const approved = await approve(url, { grant_space: 'space_team', grant_scope: 'write', grant_write_mode: 'propose', grant_days: '30' });
    expect(approved.status).toBe(302);
    const { principal, tokens } = await redeem(approved, client.clientId);
    expect(principal!.spaceIds).toEqual(['space_team']);
    expect(principal!.scopes).toEqual(['read', 'write']);
    expect(principal!.pathPrefixes).toEqual(['space:space_team:guides']);
    expect(principal!.writeMode).toBe('propose');
    expect(tokens.scope).toBe('read write');
    const [grant] = await db.select().from(schema.oauthGrants);
    expect(grant.expiresAt!.getTime() - before).toBeGreaterThan(29.9 * 86_400_000);
    expect(grant.expiresAt!.getTime() - before).toBeLessThan(30.1 * 86_400_000);
    expect(grant.requestedScopes).toEqual(['read', 'write', 'tree', 'delete']);
    expect(grant.requestedPathPrefixes).toEqual(['guides']);
  });

  it('keeps an authorization code redeemable for five minutes and no longer', async () => {
    const issuedAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(issuedAt);
    const { client, url } = await authorizeUrl();
    const inTime = await approve(url, { grant_space: 'space_team' });
    const late = await approve(url, { grant_space: 'space_team' });

    vi.setSystemTime(issuedAt + 5 * 60_000 - 1);
    await expect(redeem(inTime, client.clientId)).resolves.toMatchObject({ tokens: { token_type: 'Bearer' } });

    vi.setSystemTime(issuedAt + 5 * 60_000);
    await expect(redeem(late, client.clientId)).rejects.toMatchObject({ oauthCode: 'invalid_grant' });
  });

  it('narrows pages to a directory and rejects ones outside the request', async () => {
    const { client, url } = await authorizeUrl({ path_prefix: 'guides' });
    const outside = await approve(url, { grant_space: 'space_team', grant_path: 'other' });
    expect(outside.status).toBe(400);
    expect(await outside.text()).toContain('目录超出了应用申请的页面范围');
    const inside = await approve(url, { grant_space: 'space_team', grant_path: 'guides/api' });
    const { principal } = await redeem(inside, client.clientId);
    expect(principal!.pathPrefixes).toEqual(['space:space_team:guides/api']);
  });

  it('refuses a directory the path rules would rewrite instead of widening it', async () => {
    const { url } = await authorizeUrl();
    for (const grant_path of ['content/docs', 'content/docs/guides']) {
      const refused = await approve(url, { grant_space: 'space_team', grant_path });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('不要带 content/docs');
    }
  });

  it('rejects choices beyond the request or the account', async () => {
    const { url } = await authorizeUrl({ scope: 'read write' });
    const extraScope = await approve(url, { grant_space: 'space_team', grant_scope: 'delete' });
    expect(extraScope.status).toBe(400);
    expect(await extraScope.text()).toContain('超出了应用申请的范围');
    const hiddenSpace = await approve(url, { grant_space: 'space_hidden' });
    expect(hiddenSpace.status).toBe(400);
    expect(await hiddenSpace.text()).toContain('你现在不能读取');
    const badDays = await approve(url, { grant_space: 'space_team', grant_days: '365' });
    expect(badDays.status).toBe(400);
    expect(await db.select().from(schema.oauthAuthorizationCodes)).toHaveLength(0);
  });

  it('hides write options for read-only requests and direct writes when the app asked for proposals', async () => {
    const readOnly = await authorizeUrl({ scope: 'read' });
    const { html: readHtml } = await openConsent(readOnly.url);
    expect(readHtml).not.toContain('grant_write_mode');
    expect(readHtml).not.toContain('name="grant_scope" ');
    expect(spaceLine(readHtml, 'team')).toBe('只读');

    const proposals = await authorizeUrl({ scope: 'read write delete', write_mode: 'propose' });
    const { html } = await openConsent(proposals.url);
    expect(checked(html, 'grant_write_mode', 'propose')).toBe(true);
    expect(html).not.toContain('value="direct"');
    const forced = await approve(proposals.url, { grant_space: 'space_team', grant_write_mode: 'direct' });
    expect(forced.status).toBe(400);
    expect(await forced.text()).toContain('不能改成直接写入');
  });

  it('uses the sky palette when the site theme cookie says so', async () => {
    const { url } = await authorizeUrl();
    const response = await authorizeGET(new Request(url, { headers: { host: '127.0.0.1:3000', accept: 'text/html', cookie: 'nextstian-theme=sky' } }));
    const html = await response.text();
    expect(html).toContain('<html lang="zh-CN" class="sky">');
    expect(html).toContain('name="color-scheme" content="light"');
    expect(html).toContain(':root.sky{');
    expect(html).toContain('.remote{');
  });

  it('tells the user before approval to paste a dead loopback callback back to the app', async () => {
    const { url } = await authorizeUrl();
    const { html } = await openConsent(url);
    expect(html).toContain('运行这个应用的那台电脑');
    expect(html).not.toContain('这台电脑上的本地程序');
    const hint = html.indexOf('<p class="remote">');
    expect(hint).toBeGreaterThan(-1);
    expect(hint).toBeLessThan(html.indexOf('value="approve"'));
    expect(html).toContain('点允许后如果打不开 <code>127.0.0.1</code>，把地址栏整条网址复制给应用');
    expect(html).toContain('改用 API Key，见<a href="/keys#connect">接入页</a>');
  });

  it('shows no loopback hint for a hosted callback', async () => {
    const hosted = 'https://agent.example.com/oauth/callback';
    vi.stubEnv('NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS', hosted);
    try {
      const client = await registerOAuthClient({ name: 'Hosted Agent', redirectUris: [hosted] });
      const query = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: hosted,
        response_type: 'code',
        code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
        code_challenge_method: 'S256',
        scope: 'read',
        state: 'st',
      });
      const { response, html } = await openConsent(`${ORIGIN}/api/oauth/authorize?${query}`);
      expect(response.status).toBe(200);
      expect(html).toContain('<p class="host">agent.example.com</p>');
      expect(html).toContain('外部网站');
      expect(html).not.toContain('<p class="remote">');
      expect(html).not.toContain('地址栏整条网址');
      expect(html).not.toContain('运行这个应用的那台电脑');
    } finally {
      vi.unstubAllEnvs();
    }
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
  it('acts on the one space it is shown for and says what the ZIP leaves out', () => {
    const html = renderToStaticMarkup(createElement(ImportExportPanel, { space: { slug: 'team', name: '产品团队' } }));
    expect(html).toContain('id="import-export"');
    expect(html).toContain('只作用于本空间');
    expect(html).toContain('<code class="lg-mono text-[var(--lg-text)]">team</code>');
    expect(html).not.toContain('<select');
    expect(html).toContain('不能当作备份');
    expect(html).toContain('包含图片');
    expect(html).toContain('不含版本历史、页面权限和没有被页面引用的图片');
  });

  it('links to the block in space settings', () => {
    expect(importExportHref('team')).toBe('/spaces/team#import-export');
  });

  it.each([
    [{ hash: '#import' }, true],
    [{ hash: '#import-export' }, true],
    [{ tab: 'Export' }, true],
    [{ section: 'migrate' }, true],
    [{ hash: '#connect' }, false],
    [{ tab: 'members' }, false],
    [{}, false],
  ])('treats %o as an old import and export link: %s', (link, expected) => {
    expect(isLegacyImportExportLink(link)).toBe(expected);
  });
});
